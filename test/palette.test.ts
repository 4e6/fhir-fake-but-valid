import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { config, ROOT } from "../src/config.ts";
import { loadPalette, lookupDisplay, verifyPalette } from "../src/palette.ts";
import type { Json } from "../src/types.ts";

const net = process.env.NET === "1" ? test : test.skip;

describe("palette files", () => {
  test("diabetes has the 8 plan concepts", async () => {
    const p = await loadPalette("diabetes");
    expect(p.map((e) => e.key).sort()).toEqual(
      ["ckd3", "creatinine", "egfr", "glucose_fasting", "hba1c", "htn", "t2dm", "uacr"],
    );
    for (const e of p.filter((e) => e.kind === "lab")) expect(e.unit?.system).toBe("http://unitsofmeasure.org");
  });

  test("chile palette is the IG's code lists", async () => {
    const p = await loadPalette("chile");
    expect(p.every((e) => e.kind === "code")).toBe(true);
    expect(p.find((e) => e.key === "genero-2")?.display).toBe("Femenina (Female)");
    expect(p.find((e) => e.key === "sexo-93")?.display).toBe("Not reported");
    expect(p.some((e) => e.key === "genero-3")).toBe(false);
  });
});

describe("terminology server", () => {
  net("4548-9 is rejected, 4548-4 gets the official display", async () => {
    expect(await lookupDisplay("http://loinc.org", "4548-9")).toBeNull();
    expect(await lookupDisplay("http://loinc.org", "4548-4")).toBe("Hemoglobin A1c/Hemoglobin.total in Blood");
  });

  net("verifyPalette finds every palette code", async () => {
    for (const s of ["diabetes", "chile"]) {
      for (const r of await verifyPalette(s)) expect(["ok", "local"]).toContain(r.status);
    }
  });
});

/** The first ```json block of a prompt file: the example the model sees. */
async function promptExample(name: string): Promise<Json> {
  const text = await Bun.file(join(ROOT, "prompts", `${name}-system.md`)).text();
  const m = /```json\n([\s\S]*?)\n```/.exec(text);
  if (!m) throw new Error(`no json example in ${name}-system.md`);
  return JSON.parse(m[1]!);
}

async function validate(bundle: Json): Promise<Json[]> {
  const res = await fetch(`${config.validatorUrl}/validateResource`, {
    method: "POST",
    headers: { "Content-Type": "application/fhir+json", Accept: "application/fhir+json" },
    body: JSON.stringify(bundle),
  });
  return ((await res.json()) as Json).issue ?? [];
}
const errors = (issues: Json[]) => issues.filter((i) => i.severity === "error" || i.severity === "fatal");

describe("prompt examples validate with the jar", () => {
  net("diabetes example, extended with every palette lab and condition: 0 errors", async () => {
    const bundle = await promptExample("diabetes");
    const palette = await loadPalette("diabetes");
    const patientUrl = bundle.entry[0].fullUrl;
    const profiles = JSON.parse(await Bun.file(join(ROOT, "scenarios/diabetes/scenario.json")).text()).profiles;
    const q = (v: number, u: { system: string; code: string }) => ({ value: v, unit: u.code, system: u.system, code: u.code });
    const coding = (e: (typeof palette)[number]) => ({ coding: [{ system: e.system, code: e.code, display: e.display }] });
    let n = 0;
    const uuid = () => `urn:uuid:${crypto.randomUUID()}`;
    for (const e of palette) {
      if (e.kind === "condition") {
        // one active and one resolved condition per concept covers abatement handling
        for (const resolved of [false, true]) {
          const c: Json = {
            resourceType: "Condition", meta: { profile: [profiles.Condition] },
            clinicalStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: resolved ? "resolved" : "active" }] },
            verificationStatus: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-ver-status", code: "confirmed" }] },
            category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-category", code: "problem-list-item" }] }],
            code: coding(e), subject: { reference: patientUrl }, onsetDateTime: "2024-02-01", recordedDate: "2024-02-01",
          };
          if (resolved) c.abatementDateTime = "2025-05-01";
          bundle.entry.push({ fullUrl: uuid(), resource: c, request: { method: "POST", url: "Condition" } });
          n++;
        }
      } else if (e.kind === "lab" && e.unit) {
        const rr: Json = {};
        if (e.referenceRange?.low !== undefined) rr.low = q(e.referenceRange.low, e.unit);
        if (e.referenceRange?.high !== undefined) rr.high = q(e.referenceRange.high, e.unit);
        const o: Json = {
          resourceType: "Observation", meta: { profile: [profiles.Observation] }, status: "final",
          category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }],
          code: coding(e), subject: { reference: patientUrl }, effectiveDateTime: "2026-01-15", valueQuantity: q(5.5, e.unit),
        };
        if (Object.keys(rr).length) o.referenceRange = [rr];
        bundle.entry.push({ fullUrl: uuid(), resource: o, request: { method: "POST", url: "Observation" } });
        n++;
      }
    }
    expect(n).toBeGreaterThan(8);
    const issues = await validate(bundle);
    expect(errors(issues).map((i) => `${i.expression?.[0]}: ${i.details?.text}`)).toEqual([]);
  }, 60_000);

  net("diabetes example alone: 0 errors", async () => {
    expect(errors(await validate(await promptExample("diabetes")))).toEqual([]);
  }, 60_000);

  net("chile example: 0 errors", async () => {
    expect(errors(await validate(await promptExample("chile")))).toEqual([]);
  }, 60_000);

  net("every chile palette code validates in a PacienteCl patient", async () => {
    const bundle = await promptExample("chile");
    const pal = await loadPalette("chile");
    const pat = bundle.entry[0].resource;
    for (const [ext, prefix] of [[0, "sexo"], [1, "genero"]] as const) {
      for (const e of pal.filter((x) => x.key.startsWith(prefix + "-"))) {
        const copy = structuredClone(bundle);
        copy.entry[0].resource.extension[ext].valueCodeableConcept.coding[0] = { system: e.system, code: e.code, display: e.display };
        expect(errors(await validate(copy))).toEqual([]);
      }
    }
    expect(pat.resourceType).toBe("Patient");
  }, 120_000);
});

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { planPatients } from "../src/planner.ts";
import { dropBadKeys, sketchPalette, type Scenario } from "../src/scenarios.ts";
import type { LlmBackend, LlmRequest } from "../src/types.ts";

const sketch = (given: string, extra: object = {}) => ({
  id: "x", given, family: "F", sex: "male", birthDate: "1970-01-01", city: "C", state: "OH",
  conditions: [{ key: "t2dm", onset: "2020-01-01", status: "active" }],
  labs: [{ key: "hba1c", date: "2025-01-01", value: 8 }], story: "s", ...extra,
});
const sc = (name: string, schema: z.ZodType): Scenario => ({
  config: { name, sketchSchema: name } as any,
  text: "N adults with things.",
  systemPrompt: "",
  palette: [
    { key: "t2dm", kind: "condition", system: "s", code: "1", display: "T2DM" },
    { key: "hba1c", kind: "lab", system: "s", code: "2", display: "HbA1c" },
    { key: "sexo-2", kind: "code", system: "sexo", code: "2", display: "Mujer" },
    { key: "genero-2", kind: "code", system: "gen", code: "2", display: "Fem" },
  ],
  sketchListSchema: z.object({ patients: z.array(schema) }) as any,
});
const diabetes = sc("diabetes", z.object({ id: z.string(), given: z.string(), family: z.string(), conditions: z.array(z.any()), labs: z.array(z.any()) }).passthrough());

function mock(replies: any[][]): LlmBackend & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    name: "claude-code", calls,
    async complete(r) {
      calls.push(r);
      return { text: "", json: { patients: replies[calls.length - 1] }, stopReason: "end_turn", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    },
  };
}
const collect = async (g: AsyncGenerator<any[]>) => { const o: any[][] = []; for await (const c of g) o.push(c); return o; };

describe("planPatients", () => {
  test("small n: one call, ids reassigned, too many are trimmed", async () => {
    const b = mock([[sketch("A"), sketch("B"), sketch("C")]]);
    const chunks = await collect(planPatients(b, diabetes, 2));
    expect(chunks.flat().map((s) => s.id)).toEqual(["p01", "p02"]);
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.jsonSchema).toBeTruthy();
  });
  test("too few: asks again for the rest, passing names used", async () => {
    const b = mock([[sketch("A")], [sketch("B")]]);
    const out = (await collect(planPatients(b, diabetes, 2))).flat();
    expect(out.map((s) => s.given)).toEqual(["A", "B"]);
    expect(b.calls[1]!.user).toContain("A F");
    expect(b.calls[1]!.user).toContain("patients 2 to 2 of 2");
  });
  test("gives up after bounded tries", async () => {
    const b = mock([[], [], [], [], []]);
    await expect(collect(planPatients(b, diabetes, 2))).rejects.toThrow(/only 0 of 2/);
    expect(b.calls.length).toBeLessThanOrEqual(4);
  });
  test("n > 15: chunks of 10 with cohort position", async () => {
    const mk = (k: number, p: string) => Array.from({ length: k }, (_, i) => sketch(p + i));
    const b = mock([mk(10, "a"), mk(6, "b")]);
    const chunks = await collect(planPatients(b, diabetes, 16));
    expect(chunks.map((c) => c.length)).toEqual([10, 6]);
    expect(chunks[1]![0].id).toBe("p11");
    expect(b.calls[1]!.user).toContain("patients 11 to 16 of 16");
  });
  test("unknown palette keys: one re-ask, then dropped", async () => {
    const bad = sketch("A", { labs: [{ key: "nope", date: "d", value: 1 }, { key: "hba1c", date: "d", value: 1 }] });
    const b = mock([[bad], [bad]]);
    const out = (await collect(planPatients(b, diabetes, 1))).flat();
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1]!.user).toContain("nope");
    expect(out[0].labs.map((l: any) => l.key)).toEqual(["hba1c"]);
  });
});

describe("scenario helpers", () => {
  test("chile palette lookup separates the two code systems", () => {
    const chile = sc("chile", z.any());
    const entries = sketchPalette(chile, { id: "p01", given: "a", family: "b", sexoBiologicoCode: "2", identidadGeneroCode: "2" });
    expect(entries.map((e) => e.key)).toEqual(["sexo-2", "genero-2"]);
  });
  test("dropBadKeys", () => {
    const s = dropBadKeys(diabetes, sketch("A", { conditions: [{ key: "zz" }] }) as any);
    expect(s.conditions).toEqual([]);
  });
});

test("checkCompleteness: a bundle that lost a planned resource is an error", async () => {
  const { checkCompleteness, loadScenario } = await import("../src/scenarios.ts");
  const s = await loadScenario("diabetes");
  const sketch: any = { id: "p01", given: "A", family: "B", conditions: [{ key: "t2dm" }], labs: [{ key: "hba1c" }, { key: "hba1c" }] };
  const of = (...types: string[]): any => ({ resourceType: "Bundle", type: "transaction", entry: types.map((resourceType) => ({ resource: { resourceType } })) });
  expect(checkCompleteness(s, sketch, of("Patient", "Condition", "Observation", "Observation"))).toEqual([]);
  expect(checkCompleteness(s, sketch, of("Patient", "Condition", "Observation")).map((i) => i.messageId)).toEqual(["LOCAL_incomplete"]);
  expect(checkCompleteness(s, sketch, of())).toHaveLength(3);
});

test("diabetes patients get unique record numbers", async () => {
  const { loadScenario } = await import("../src/scenarios.ts");
  const s = await loadScenario("diabetes");
  const person = (given: string) => ({ id: "x", given, family: "B", sex: "male", birthDate: "1970-01-01", city: "C", state: "IL", conditions: [], labs: [], story: "" });
  const backend: any = { name: "claude-code", complete: async () => ({ text: "", json: { patients: [person("A"), person("C")] }, stopReason: "tool_use", usage: {} }) };
  const out: any[] = [];
  for await (const c of planPatients(backend, s, 2)) out.push(...c);
  expect(out[0].mrn).toMatch(/^MRN-\d{8}$/);
  expect(out[0].mrn).not.toBe(out[1].mrn);
});

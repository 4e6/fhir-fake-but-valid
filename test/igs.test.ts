import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.ts";
import { closure, Ig, keyElements, localCodes, Package, summarize } from "../src/igPackage.ts";
import { acceptedName, aidboxIds, BadRequest, checkManifest, draftProblems, fillBase, parsePackageId, prepareIg, readIg, startCreate, startLoad, startPrepare, startUpload, type IgDeps } from "../src/igs.ts";
import { recipeProblems, type RecipeAnswer } from "../src/recipe.ts";
import { checkCompleteness, listScenarios, loadScenario, sketchPalette } from "../src/scenarios.ts";
import type { Json } from "../src/types.ts";

const B = "https://fake-but-valid.test/ig/THIS-IG";
const draft = () => ({
  name: "clinic", title: "Clinic", population: "N athletes",
  resources: [
    { resourceType: "CodeSystem", id: "sport", url: `${B}/CodeSystem/sport`, version: "1.0.0", name: "Sport", content: "complete", concept: [{ code: "run", display: "Running" }, { code: "swim", display: "Swimming" }] },
    { resourceType: "ValueSet", id: "sport", url: `${B}/ValueSet/sport`, version: "1.0.0", name: "Sports", compose: { include: [{ system: `${B}/CodeSystem/sport` }] } },
    { resourceType: "StructureDefinition", id: "main-sport", url: `${B}/StructureDefinition/main-sport`, name: "MainSport", kind: "complex-type", type: "Extension", derivation: "constraint", abstract: false,
      differential: { element: [{ id: "Extension", path: "Extension" }, { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, type: [{ code: "Coding" }], binding: { strength: "required", valueSet: `${B}/ValueSet/sport` } }] } },
    { resourceType: "StructureDefinition", id: "athlete", url: `${B}/StructureDefinition/athlete`, name: "Athlete", title: "Athlete", kind: "resource", type: "Patient", derivation: "constraint", abstract: false,
      differential: { element: [
        { id: "Patient", path: "Patient" },
        { id: "Patient.extension:mainSport", path: "Patient.extension", sliceName: "mainSport", min: 1, max: "1", type: [{ code: "Extension", profile: [`${B}/StructureDefinition/main-sport`] }] },
        { id: "Patient.birthDate", path: "Patient.birthDate", min: 1 },
        { id: "Patient.contact.name", path: "Patient.contact.name", min: 1 },
      ] } },
  ] as Json[],
});
const recipe = (url: string, system: string): RecipeAnswer => ({
  population: "N athletes", palette: [{ key: "sport-running", system, code: "run", display: "wrong name", valueSet: system.replace("CodeSystem", "ValueSet") }, { key: "sport-golf", system, code: "golf", display: "Golf", valueSet: "" }],
  records: [{ key: "patient", type: "Patient", profile: url, perPatient: "one", fields: [{ name: "mainSport", type: "code", description: "sport", codes: ["sport-running", "sport-golf"] }] }],
});

const realDir = config.igsDir;
const tmp = mkdtempSync(join(tmpdir(), "fbv-igs-"));
beforeEach(() => { rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp); config.igsDir = tmp; });
afterAll(() => { config.igsDir = realDir; rmSync(tmp, { recursive: true, force: true }); });

function fakes(answers: Json[], over: Partial<IgDeps> = {}) {
  const log: { loaded: string[]; put: Json[]; asked: string[] } = { loaded: [], put: [], asked: [] };
  const deps: IgDeps = {
    backend: async () => ({ name: "claude-code", complete: async (req) => {
      log.asked.push(req.user);
      return { text: "", json: answers.shift(), stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
    } }),
    loadIg: async (s) => { log.loaded.push(s); },
    snapshot: async (p) => ({ ...p, snapshot: p.differential }),
    validateResource: async () => [],
    putCanonical: async (r) => { log.put.push(r); return undefined; },
    fetch: async () => new Response("", { status: 404 }),
    ...over,
  };
  return { deps, log };
}

async function tgz(manifest: Json, resources: Json[]): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "fbv-tgz-"));
  mkdirSync(join(dir, "package"));
  writeFileSync(join(dir, "package", "package.json"), JSON.stringify(manifest));
  for (const r of resources) writeFileSync(join(dir, "package", `${r.resourceType}-${r.id}.json`), JSON.stringify(r));
  await Bun.spawn(["tar", "-czf", "out.tgz", "package"], { cwd: dir }).exited;
  const bytes = new Uint8Array(readFileSync(join(dir, "out.tgz")));
  rmSync(dir, { recursive: true });
  return bytes;
}

describe("what may reach the shared validator", () => {
  test("package ids are names, never paths or urls", () => {
    expect(parsePackageId(" hl7.fhir.uv.ips#2.0.1 ")).toEqual({ name: "hl7.fhir.uv.ips", version: "2.0.1" });
    expect(parsePackageId("de.basisprofil.r4@1.6.0").version).toBe("1.6.0");
    for (const bad of ["", "ips", "/etc/passwd", "../x.y", "http://evil.example/x.tgz", "a.b#../../x", "a.b/c", "a..b"]) expect(() => parsePackageId(bad)).toThrow(BadRequest);
  });

  test("other FHIR versions and a newer US Core are refused", () => {
    checkManifest({ name: "x", fhirVersions: ["4.0.1"], dependencies: { "hl7.fhir.us.core": "6.1.0" } });
    expect(() => checkManifest({ name: "x", fhirVersions: ["5.0.0"] })).toThrow("R4");
    expect(() => checkManifest({ name: "x", fhirVersions: ["4.0.1"], dependencies: { "hl7.fhir.us.core": "10.0.0" } })).toThrow("US Core");
  });

  test("a created IG can only use its own addresses, safe ids and one Patient profile", () => {
    expect(draftProblems(draft())).toEqual([]);
    const d = draft();
    d.resources[3].url = "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient";
    d.resources[0].id = "../../x";
    expect(draftProblems(d).join("\n")).toMatch(/id must be[\s\S]*url must start/);
    expect(draftProblems({ resources: draft().resources.slice(0, 2) }).join()).toContain("exactly one Patient");
    expect(draftProblems({})).toHaveLength(1);
    expect(JSON.stringify(fillBase(draft().resources, "my-ig"))).not.toContain("THIS-IG");
  });
});

describe("reading an IG", () => {
  const open = () => {
    const dir = join(tmp, "pkg"); mkdirSync(dir);
    for (const r of fillBase(draft().resources, "x")) writeFileSync(join(dir, `${r.resourceType}-${r.id}.json`), JSON.stringify(r));
    return new Ig(new Package(dir), join(tmp, "no-cache"));
  };
  const url = "https://fake-but-valid.test/ig/x";

  test("finds the profiles, what they need, and their codes", () => {
    const ig = open(), p = ig.profiles();
    expect(p.map((x) => x.id)).toEqual(["athlete"]);
    expect(summarize(p[0]).needs).toEqual(["main sport (extension)", "birthDate"]);
    expect(keyElements(p[0]).map((e) => e.id)).not.toContain("Patient.contact.name"); // only when there's a contact
    expect(localCodes(ig, `${url}/ValueSet/sport|1.0.0`)!.codes.map((c) => c.display)).toEqual(["Running", "Swimming"]);
  });

  test("uploads dependencies first and keeps a CodeSystem's and a ValueSet's id apart", () => {
    const all = closure(open(), [`${url}/StructureDefinition/athlete`]);
    expect(all.map((x) => x.resourceType + x.id)).toEqual(["CodeSystemsport", "ValueSetsport", "StructureDefinitionmain-sport", "StructureDefinitionathlete"]);
    expect(aidboxIds(all, false).slice(0, 2).map((x) => x.id)).toEqual(["sport", "sport-vs"]);
    const ids = aidboxIds(all, true).map((x) => x.id);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^fbv-[0-9a-f]{8}-[a-z-]+$/);
  });
});

describe("create, prepare, run", () => {
  test("a description becomes a scenario with checked codes", async () => {
    const id = "athletes-with-a-main-sport", url = `https://fake-but-valid.test/ig/${id}`;
    const { deps, log } = fakes([draft(), recipe(`${url}/StructureDefinition/athlete`, `${url}/CodeSystem/sport`)]);
    const made = await startCreate("Athletes with a main sport and a birth date", deps).done;
    expect(made).toMatchObject({ id, status: "choose", title: "Clinic", population: "N athletes", chosen: [`${url}/StructureDefinition/athlete`] });
    expect(made.profiles[0]!.codes).toEqual([{ name: "Sports", list: ["Running", "Swimming"] }]);
    expect(await listScenarios()).not.toContainEqual({ name: id, title: "Clinic" }); // nothing to run yet

    expect((await startPrepare(id, made.chosen, "", deps).done).error).toBeUndefined();
    expect(readIg(id)!.status).toBe("ready");
    const s = await loadScenario(id);
    expect(s.palette).toEqual([{ key: "sport-running", kind: "code", system: `${url}/CodeSystem/sport`, code: "run", display: "Running" }]); // golf isn't in the code list
    expect(s.systemPrompt).toContain(`${url}/StructureDefinition/athlete`);
    expect(s.config.igSource).toBe(`${id}/package`);
    expect(log.loaded.every((x) => x === join(tmp, id, "package"))).toBe(true);
    expect(log.put).toHaveLength(4);

    const sketch: Json = { id: "p01", given: "A", family: "B", sex: "female", birthDate: "1990-01-01", story: "", patient: { mainSport: "sport-running" } };
    expect(s.sketchListSchema.safeParse({ patients: [sketch] }).success).toBe(true);
    expect(s.sketchListSchema.safeParse({ patients: [{ ...sketch, patient: { mainSport: "sport-golf" } }] }).success).toBe(false);
    expect(sketchPalette(s, sketch)).toHaveLength(1);

    expect(await prepareIg(s.config, deps)).toBeUndefined();
    expect(await prepareIg(s.config, { ...deps, putCanonical: async () => "no thanks" })).toContain("no thanks");
    await expect(prepareIg(s.config, { ...deps, validateResource: async () => [{ severity: "error", message: "", expression: "", messageId: "VALIDATION_VAL_PROFILE_UNKNOWN_x" }] })).rejects.toThrow("doesn't know");
  });

  test("validator errors go back to Claude; an unsafe draft never reaches the validator", async () => {
    const bad = draft(); bad.resources[0].url = "http://hl7.org/fhir/CodeSystem/x";
    let n = 0;
    const { deps, log } = fakes([bad, draft(), draft()], { validateResource: async () => (n++ === 0 ? [{ severity: "error", message: "broken rule", expression: "CodeSystem.x", messageId: "m" }] : []) });
    const r = await startCreate("Athletes with a main sport", deps).done;
    expect(r.status).toBe("choose");
    expect(log.asked[1]).toContain("url must start");
    expect(log.asked[2]).toContain("broken rule");
    expect(log.loaded).toHaveLength(3); // two drafts, and once more to open the good one
  });

  test("loads an uploaded package with its dependencies, and says why a bad one fails", async () => {
    const { deps, log } = fakes([]);
    const bytes = await tgz({ name: "my.ig", version: "1.2.0", title: "My IG", fhirVersions: ["4.0.1"], dependencies: { "hl7.fhir.r4.core": "4.0.1", "hl7.fhir.uv.ips": "2.0.1" } }, fillBase(draft().resources, "up"));
    const r = await startUpload("my.ig.tgz", bytes, deps).done;
    expect(r).toMatchObject({ status: "choose", title: "My IG 1.2.0" });
    expect(log.loaded).toEqual(["hl7.fhir.uv.ips#2.0.1", join(tmp, r.id, "package.tgz")]);
    expect(() => startUpload("x.tgz", new TextEncoder().encode("{}"), deps)).toThrow(BadRequest);
    const evil = await startUpload("e.tgz", await tgz({ name: "e", fhirVersions: ["4.0.1"], dependencies: { "/etc": "x" } }, []), deps).done;
    expect(evil.error).toContain("Unusual dependency");
    const dir = mkdtempSync(join(tmpdir(), "fbv-link-"));
    mkdirSync(join(dir, "package"));
    await Bun.spawn(["ln", "-s", join(tmp, r.id, "package", "package.json"), "package/package.json"], { cwd: dir }).exited;
    await Bun.spawn(["tar", "-czf", "out.tgz", "package"], { cwd: dir }).exited;
    expect((await startUpload("link.tgz", new Uint8Array(readFileSync(join(dir, "out.tgz"))), deps).done).error).toContain("isn't a FHIR package");
    rmSync(dir, { recursive: true });
    const gone = await startLoad("no.such.package", deps).done;
    expect(gone).toMatchObject({ status: "failed", error: 'The FHIR registry has no package "no.such.package"' });
  });

  test("prepare accepts only this IG's profiles", () => {
    expect(() => startPrepare("../../etc", ["x"], "")).toThrow(BadRequest);
    expect(existsSync(join(tmp, "etc"))).toBe(false);
  });
});

test("a recipe must cover every chosen profile with usable names", () => {
  const a = recipe("u1", "s");
  expect(recipeProblems(a, [{ url: "u1", type: "Patient" }])).toEqual([]);
  a.records[0]!.fields[0]!.codes.push("nope");
  a.records.push({ key: "story", type: "Observation", profile: "zzz", perPatient: "", fields: [] });
  const p = recipeProblems(a, [{ url: "u1", type: "Patient" }, { url: "u2", type: "Condition" }]).join("\n");
  for (const x of ['"nope"', '"story" is reserved', '"zzz" is not one', "u2 needs exactly one"]) expect(p).toContain(x);
});

test("completeness counts by profile, so an untagged or missing resource can't pass", () => {
  const scenario: Json = { config: { multiProfiles: { Observation: ["hr", "bp"] } }, recipe: { records: [
    { key: "patient", type: "Patient", fields: [] }, { key: "rates", type: "Observation", profile: "hr", fields: [] }, { key: "pressures", type: "Observation", profile: "bp", fields: [] }] } };
  const obs = (p?: string) => ({ resource: { resourceType: "Observation", ...(p ? { meta: { profile: [p] } } : {}) } });
  const check = (...entry: Json[]) => checkCompleteness(scenario as any, { id: "p", given: "", family: "", rates: [{}], pressures: [{}] }, { resourceType: "Bundle", type: "transaction", entry });
  const patient = { resource: { resourceType: "Patient" } };
  expect(check(patient, obs("hr"), obs("bp"))).toEqual([]);
  expect(check(patient, obs("hr"), obs("hr"))).toHaveLength(2);
  expect(check(patient, obs("hr"), obs("bp"), obs())).toHaveLength(1);
  expect(check()).toHaveLength(3);
});

test("takes the name the validator accepts", () => {
  expect(acceptedName("Invalid display 'MMR' for 'http://hl7.org/fhir/sid/cvx#03'. Valid displays for 'en': 'measles, mumps and rubella virus vaccine' (en)")).toBe("measles, mumps and rubella virus vaccine");
  expect(acceptedName("Wrong Display Name 'x' for http://loinc.org#1. Valid display is one of 2 choices: 'Bob's test' (en) or 'B' (en)")).toBe("Bob's test");
  expect(acceptedName("Unknown code 'x'")).toBeUndefined();
});

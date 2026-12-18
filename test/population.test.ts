import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.ts";
import { extractCode } from "../src/builder.ts";
import { forgetGenerator, FUNCTIONS_VERSION, generatorKey, loadGenerator, saveGenerator } from "../src/generatorCache.ts";
import { checkPopulation, runPopulation } from "../src/population.ts";
import { loadScenario } from "../src/scenarios.ts";

const good = await Bun.file(join(import.meta.dir, "fixtures/population-diabetes.mjs")).text();
const diabetes = await loadScenario("diabetes");
const chile = await loadScenario("chile");
const tmp = mkdtempSync(join(tmpdir(), "fbv-pop-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** The good module with one piece changed, to make each kind of problem. */
const broken = (from: string | RegExp, to: string) => { const c = good.replace(from, to); expect(c).not.toBe(good); return c; };

describe("population module", () => {
  test("the same seed gives the same patients, another seed different ones", async () => {
    const a = await runPopulation(good, diabetes, 20, 7), b = await runPopulation(good, diabetes, 20, 7), c = await runPopulation(good, diabetes, 20, 8);
    expect(b.sketches).toEqual(a.sketches);
    expect(c.sketches).not.toEqual(a.sketches);
    expect(a.sketches.map((s) => s.id).slice(0, 2)).toEqual(["p01", "p02"]);
    expect(new Set(a.sketches.map((s: any) => s.mrn)).size).toBe(20);
    expect(a.sketches[0]!.mrn).toMatch(/^MRN-\d{8}$/);
  });

  test("a stated proportion holds exactly, also in a small cohort", async () => {
    for (const n of [10, 50, 333]) {
      const r = await runPopulation(good, diabetes, n, 3);
      const ckd = r.sketches.filter((s: any) => s.conditions.some((c: any) => c.key === "ckd3")).length;
      expect(ckd).toBe(Math.round(0.3 * n));
      expect(r.facts.find((f) => f.label === "Hypertension")!.actual).toBe(Math.round(0.5 * n) / n);
    }
  });

  test("the module passes its 2,000-patient check", async () => {
    expect(await checkPopulation(good, diabetes)).toEqual([]);
  });

  test("repeated names are redrawn, and a repeated run is never accepted", async () => {
    const same = `export function patient(ctx) { return { given: "Ann" + ctx.int(1, 3), family: "Poe" + ctx.int(1, 40), sex: "male", birthDate: "1970-01-01", city: "X", state: "IL", conditions: [], labs: [], story: "" }; }
      export const facts = [];`;
    const r = await runPopulation(same, diabetes, 30, 1);
    expect(new Set(r.sketches.map((s) => `${s.given} ${s.family}`)).size).toBe(30);
    const runs = `export function patient(ctx) { return { given: "G" + ctx.i, family: "F", prefix: "Sr.", sexoBiologicoCode: "1", identidadGeneroCode: "1", birthDate: "1970-01-01", run: ctx.int(1, 3) + "-9", phone: "1", city: "X" }; }
      export const facts = [];`;
    await expect(runPopulation(runs, chile, 5, 1)).rejects.toThrow("keep repeating");
  });

  test("a patient() that throws is redrawn in a real run, and a problem in the check", async () => {
    const flaky = broken("export function patient(ctx) {", "export function patient(ctx) { if (ctx.i % 7 === 0 && ctx.random() < 0.9) throw new Error('boom');");
    expect((await runPopulation(flaky, diabetes, 30, 1)).sketches.length).toBe(30);
    expect((await checkPopulation(flaky, diabetes)).join("\n")).toContain("boom");
  });

  test("each kind of problem is reported", async () => {
    const problems = async (code: string) => (await checkPopulation(code, diabetes)).join("\n");
    expect(await problems(broken(`sex, birthDate, city`, `sex, birthDate: 5, city`))).toContain("don't match the schema");
    expect(await problems(broken(`key: "hba1c"`, `key: "nope"`))).toContain("palette keys that don't exist: nope");
    expect(await problems(broken(`ctx.share("ckd", 0.3)`, `ctx.chance(0.1)`))).toContain(`fact "Chronic kidney disease" asked 30%`);
    expect(await problems(broken(/export const facts = \[[\s\S]*$/, "export const facts = [];"))).toContain("`facts` is empty");
    expect(await problems(broken(/const MALE = .*\n/, `const MALE = ["Al", "Bo"];\n`).replace(/const FEMALE = .*\n/, `const FEMALE = ["Cy", "Di"];\n`).replace(/const FAMILY = .*\n/, `const FAMILY = ["X", "Y", "Z"];\n`))).toContain("different full names");
    expect(await problems(broken(`ctx.addDays(q, ctx.int(-10, 10))`, `"2024-02-30"`))).toContain("not a real date");
    expect(await problems(broken(`ctx.addDays(q, ctx.int(-10, 10))`, `"2027-03-01"`))).toContain("after 2026-12-01");
    expect(await problems(broken(`onset: ctx.dateBetween("2012-01-01", "2023-06-30")`, `onset: "1900-01-01"`))).toContain("before the patient's birthDate");
    expect(await problems(broken(`const sex =`, `const jitter = Math.random(); const sex =`))).toContain("Math.random is not available");
    expect(await problems(broken(`const sex =`, `const t = Date.now(); const sex =`))).toContain("Date.now()");
    expect(await problems(broken(`const sex =`, `const t = new Date(); const sex =`))).toContain("without arguments");
    expect(await problems(`export const facts = [];`)).toContain("no exported patient");
    const was = config.builderTimeoutMs;
    config.builderTimeoutMs = 3000; // the default minute would make this test slow
    try { expect(await problems(`export function patient() { while (true); }`)).toContain("didn't finish"); } finally { config.builderTimeoutMs = was; }
  }, 120_000);

  test("async modules, future datetimes and faults only in small cohorts are named", async () => {
    const problems = async (code: string) => (await checkPopulation(code, diabetes)).join("\n");
    const wrap = (body: string) => broken("export function patient(", "function make(") + `\nexport ${body}\n`;
    expect(await problems(wrap("async function patient(ctx) { return make(ctx); }"))).toContain("must not be async");
    expect(await problems(wrap("function patient(ctx) { const s = make(ctx); s.labs[0].date = '2031-06-01T00:00:00Z'; return s; }"))).toContain("is after");
    expect(await problems(wrap("function patient(ctx) { const s = make(ctx); s.labs[0].date = '2024-6-1'; return s; }"))).toContain("not a real date as YYYY-MM-DD");
    expect(await problems(wrap("function patient(ctx) { if (ctx.n < 100) throw new Error('too few'); return make(ctx); }"))).toMatch(/with ctx\.n = 50: .*too few/);
  });

  test.if(process.platform === "darwin")("the module gets no environment and can't write files", async () => {
    const probe = (body: string) => `import fs from "node:fs"; export function patient(ctx) { let r = "blocked"; try { ${body} } catch {} return { given: r + ctx.i, family: "x", sex: "male", birthDate: "1970-01-01", city: "c", state: "s", conditions: [], labs: [], story: "" }; }
      export const facts = [];`;
    const r = await runPopulation(probe(`r = JSON.stringify(Object.keys(process.env)); fs.writeFileSync("/tmp/fbv-pop-escape", "x"); r = "wrote";`), diabetes, 1, 1);
    expect(r.sketches[0]!.given).toBe("[]0"); // process.env is empty, and the write threw before "wrote"
  });

  test("extractCode asks for the named export", () => {
    expect(extractCode("```js\nexport function patient(c) {}\n```", "patient")).toContain("patient");
    expect(() => extractCode("export function build() {}", "patient")).toThrow("no exported patient");
  });
});

describe("saved generators", () => {
  const dir = join(tmp, "gen");
  const pair = { population: "export function patient(){}", builder: "export function build(){}" };

  test("a saved pair comes back, and an unreadable or foreign file is a miss", async () => {
    expect(await loadGenerator(diabetes, dir)).toBeUndefined();
    await saveGenerator(diabetes, pair, dir);
    expect(await loadGenerator(diabetes, dir)).toMatchObject(pair);
    expect(readdirSync(join(dir, "diabetes"))).toEqual(["saved.json"]); // no temp file left
    writeFileSync(join(dir, "diabetes", "saved.json"), "{ not json");
    expect(await loadGenerator(diabetes, dir)).toBeUndefined();
  });

  test("a forgotten pair is gone, and forgetting a missing one is fine", async () => {
    const dir = join(tmp, "forget");
    await saveGenerator(diabetes, { population: "p", builder: "b" }, dir);
    await forgetGenerator(diabetes, dir);
    await forgetGenerator(diabetes, dir);
    expect(await loadGenerator(diabetes, dir)).toBeUndefined();
  });

  test("the key changes with the scenario text, the guide, the palette and the sketch schema", async () => {
    const k = await generatorKey(diabetes);
    expect(await generatorKey({ ...diabetes })).toBe(k);
    expect(await generatorKey({ ...diabetes, text: diabetes.text + " More." })).not.toBe(k);
    expect(await generatorKey({ ...diabetes, systemPrompt: diabetes.systemPrompt + "x" })).not.toBe(k);
    expect(await generatorKey({ ...diabetes, palette: diabetes.palette.slice(1) })).not.toBe(k);
    expect(await generatorKey(chile)).not.toBe(k);
    await saveGenerator(diabetes, pair, dir);
    expect(await loadGenerator({ ...diabetes, systemPrompt: "other" }, dir)).toBeUndefined();
    expect(FUNCTIONS_VERSION).toBeGreaterThan(0);
  });
});

// "instant" mode, part 1: Claude writes the module that invents patients; we run it in the sandbox for any cohort size.
import { z } from "zod";
import { completeCode } from "./builder.ts";
import { template } from "./generator.ts";
import { runSandboxed, sandboxFailure } from "./sandbox.ts";
import { badPaletteKeys, type Scenario, type Sketch } from "./scenarios.ts";
import type { LlmBackend } from "./types.ts";

const SYSTEM = "You write small, correct JavaScript modules that invent synthetic patients. Output only code.";
const MAX_DATE = "2026-12-01";
const TRIAL_N = 2000;
const TRIAL_SEED = 20261218;

export interface Fact { label: string; target: number; actual: number | null }

// Runs inside the child process. Patient i is drawn from a generator seeded by (seed, i, attempt), so the same seed gives
// the same cohort. Nothing here may use Math.random or the clock, and the module can't either.
const RUNNER = `
const { seed, n, palette } = await Bun.stdin.json();
for (const k of ["log", "info", "warn", "error", "debug"]) console[k] = () => {};
const RealDate = Date;
const blocked = (what) => () => { throw new Error(what + " is not available here: use the seeded ctx helpers"); };
Math.random = blocked("Math.random");
globalThis.Date = class extends RealDate {
  constructor(...a) { if (!a.length) blocked("new Date() without arguments")(); super(...a); }
  static now() { blocked("Date.now()")(); }
};
const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619); return h >>> 0; };
const rng = (s) => { let a = hash(s); return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const DAY = 86400000;
const day = (s) => RealDate.parse(s + "T00:00:00Z");
const iso = (ms) => new RealDate(ms).toISOString().slice(0, 10);
const shares = new Map();
const shareSet = (name, p) => {
  const key = name + "|" + p;
  if (!shares.has(key)) {
    const r = rng(seed + "|share|" + name + "|" + n), idx = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    shares.set(key, new Set(idx.slice(0, Math.round(p * n))));
  }
  return shares.get(key);
};
const makeCtx = (i, attempt) => {
  const r = rng(seed + "|" + i + "|" + attempt);
  const int = (a, b) => a + Math.floor(r() * (b - a + 1));
  return {
    i, n, palette: structuredClone(palette), random: r, int,
    number: (a, b, d = 1) => +(a + r() * (b - a)).toFixed(d),
    normal: (m, sd) => m + sd * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()),
    chance: (p) => r() < p,
    pick: (list) => list[Math.floor(r() * list.length)],
    weighted: (pairs) => { let x = r() * pairs.reduce((s, p) => s + p[1], 0); for (const [v, w] of pairs) if ((x -= w) < 0) return v; return pairs[pairs.length - 1][0]; },
    share: (name, p) => shareSet(name, p).has(i),
    dateBetween: (from, to) => iso(day(from) + int(0, Math.max(0, Math.round((day(to) - day(from)) / DAY))) * DAY),
    addDays: (d, k) => iso(day(d) + k * DAY),
  };
};
const out = { sketches: [], facts: [], problems: [], firstNames: [] };
try {
  const mod = await import("./population.mjs");
  if (typeof mod.patient !== "function") throw new Error("no exported patient function");
  const problem = (m) => { if (out.problems.length < 30 && !out.problems.includes(m)) out.problems.push(m); };
  const names = new Map(), runs = new Set();
  for (let i = 0; i < n; i++) {
    let got;
    for (let attempt = 0; attempt < 40 && !got; attempt++) {
      let s;
      try {
        const made = mod.patient(makeCtx(i, attempt));
        if (typeof made?.then === "function") throw new Error("patient must not be async: return the object itself");
        s = JSON.parse(JSON.stringify(made));
      }
      catch (e) { problem("patient(ctx) threw: " + (e?.message ?? e)); continue; }
      if (!s || typeof s !== "object" || Array.isArray(s)) { problem("patient(ctx) must return an object"); continue; }
      const name = String(s.given) + " " + String(s.family);
      if (i < 300 && attempt === 0) out.firstNames.push(name);
      if (s.run !== undefined && runs.has(s.run)) continue;
      // A repeated name is redrawn at first; after 20 tries it's fine with another birth date.
      if (names.get(name)?.has(s.birthDate) || (attempt < 20 && names.has(name))) continue;
      if (!names.has(name)) names.set(name, new Set());
      names.get(name).add(s.birthDate);
      if (s.run !== undefined) runs.add(s.run);
      got = s;
    }
    if (!got) throw new Error("could not draw a new patient " + i + " in 40 tries: names or run numbers keep repeating");
    out.sketches.push(got);
  }
  if (!Array.isArray(mod.facts)) problem("the module has no exported facts array");
  else for (const f of mod.facts) {
    try {
      if (typeof f?.label !== "string" || typeof f.target !== "number" || !(f.target >= 0 && f.target <= 1) || typeof f.of !== "function") throw new Error("each fact needs a label, a target from 0 to 1 and an of function");
      let yes = 0, seen = 0;
      for (const s of out.sketches) {
        const v = f.of(structuredClone(s));
        if (v === null) continue;
        if (typeof v !== "boolean") throw new Error("of(sketch) must return true, false or null, not " + String(v));
        seen++; if (v) yes++;
      }
      out.facts.push({ label: f.label, target: f.target, actual: seen ? yes / seen : null });
    } catch (e) { problem("fact " + JSON.stringify(f?.label) + ": " + (e?.message ?? e)); }
  }
} catch (e) { out.error = e?.message ?? String(e); }
await Bun.write(Bun.stdout, JSON.stringify(out));
`;

interface Drawn { sketches: Sketch[]; facts: Fact[]; problems: string[]; firstNames: string[] }

async function draw(code: string, scenario: Scenario, n: number, seed: number, timeoutMs?: number): Promise<Drawn> {
  const r = await runSandboxed({ "population.mjs": code, "run.mjs": RUNNER }, "run.mjs",
    { seed, n, palette: Object.fromEntries(scenario.palette.map((p) => [p.key, p])) }, timeoutMs);
  let out: Drawn & { error?: string };
  try { out = JSON.parse(r.stdout); } catch { throw new Error(sandboxFailure(r, "patient module")); }
  if (out.error) {
    // The module's own errors are the cause when patients can't be drawn at all.
    const why = out.problems?.length ? ` (${out.problems.slice(0, 3).join("; ")})` : "";
    throw new Error(out.error.startsWith("no exported") ? `The patient module has ${out.error}` : `The patient module failed: ${out.error}${why}`);
  }
  return out;
}

const pad = (n: number) => Math.max(2, String(n).length);
/** Ids come from here, set before the schema check; the record number after it, because the schema strips what it doesn't know. */
function finish(scenario: Scenario, drawn: Sketch[], seed: number, n: number): { sketches: Sketch[] } | { issues: string[] } {
  const withIds = drawn.map((s, i) => ({ ...s, id: `p${String(i + 1).padStart(pad(n), "0")}` }));
  const parsed = scenario.sketchListSchema.safeParse({ patients: withIds });
  if (!parsed.success) {
    const groups = new Map<string, { count: number; text: string }>();
    for (const i of parsed.error.issues) {
      const where = i.path.slice(2).join(".").replace(/\.\d+/g, "[*]");
      const g = groups.get(where + i.message) ?? { count: 0, text: `${where || "patient"}: ${i.message}` };
      g.count++; groups.set(where + i.message, g);
    }
    return { issues: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 8).map((g) => `${g.count} patient(s) don't match the schema, ${g.text}`) };
  }
  // 7919 shares no factor with 10^8, so i -> record number never repeats within the cohort.
  const base = seed % 1e8;
  return { sketches: parsed.data.patients.map((s, i) => ("run" in s ? s : { ...s, mrn: `MRN-${String((base + 7919 * i) % 1e8).padStart(8, "0")}` })) };
}

export async function writePopulation(backend: LlmBackend, scenario: Scenario): Promise<string> {
  return completeCode(backend, "generator", await askText("population-user.md", scenario), "patient", SYSTEM);
}

export async function askText(file: string, scenario: Scenario, extra: Record<string, string> = {}): Promise<string> {
  let t = (await template(file))
    .replace("{{description}}", () => scenario.text)
    .replace("{{schema}}", () => JSON.stringify(sketchSchemaText(scenario)))
    .replace("{{palette}}", () => JSON.stringify(scenario.palette));
  for (const [k, v] of Object.entries(extra)) t = t.replace(`{{${k}}}`, () => v);
  return t;
}

/** The sketch's JSON schema as Claude sees it: without `id`, which we set. */
export function sketchSchemaText(scenario: Scenario): unknown {
  const { $schema, ...schema } = z.toJSONSchema(scenario.sketchListSchema as z.ZodType) as any;
  const item = schema.properties.patients.items;
  delete item.properties.id;
  if (Array.isArray(item.required)) item.required = item.required.filter((k: string) => k !== "id");
  return item;
}

export async function repairPopulation(backend: LlmBackend, scenario: Scenario, code: string, problems: string[]): Promise<string> {
  const first = await draw(code, scenario, 1, TRIAL_SEED).catch(() => undefined);
  return completeCode(backend, "repairer", await askText("population-repair-user.md", scenario, {
    code, problems: problems.map((p) => `- ${p}`).join("\n"), sketch: first ? JSON.stringify(first.sketches[0]) : "(it made none)",
  }), "patient", SYSTEM);
}

const real = (s: string) => { const d = new Date(s + "T00:00:00Z"); return !isNaN(+d) && d.toISOString().slice(0, 10) === s; };
function dateProblems(sketches: Sketch[]): string[] {
  const bad = new Map<string, number>();
  const note = (m: string) => bad.set(m, (bad.get(m) ?? 0) + 1);
  const walk = (v: unknown, path: string, birth: string | undefined) => {
    const date = typeof v === "string" ? /^(\d{4}-\d{1,2}-\d{1,2})(T\S*)?$/.exec(v)?.[1] : undefined;
    if (date) {
      if (!real(date)) note(`${path} is not a real date as YYYY-MM-DD`);
      else if (date > MAX_DATE) note(`${path} is after ${MAX_DATE}`);
      else if (birth && real(birth) && date < birth) note(`${path} is before the patient's birthDate`);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, path.replace(/\[\*\]$/, "") + "[*]", birth));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, birth);
  };
  for (const s of sketches) walk(s, "", typeof s.birthDate === "string" ? s.birthDate : undefined);
  return [...bad].slice(0, 6).map(([m, c]) => `${c} date(s): ${m}`);
}

/** The check before a population module is used: 2,000 patients, no validator and no Claude. Empty when it passes. */
export async function checkPopulation(code: string, scenario: Scenario): Promise<string[]> {
  let d: Drawn;
  try { d = await draw(code, scenario, TRIAL_N, TRIAL_SEED); } catch (e) { return [(e as Error).message]; }
  const problems = [...d.problems];
  // Code can also go wrong only in a small cohort, for example when it divides by ctx.n.
  for (const n of [1, 50]) {
    try {
      const small = await draw(code, scenario, n, TRIAL_SEED);
      const fin = finish(scenario, small.sketches, TRIAL_SEED, n);
      problems.push(...[...small.problems, ...("issues" in fin ? fin.issues : [])].filter((p) => !problems.includes(p)).map((p) => `with ctx.n = ${n}: ${p}`));
    } catch (e) { problems.push(`with ctx.n = ${n}: ${(e as Error).message}`); }
  }
  const fin = finish(scenario, d.sketches, TRIAL_SEED, TRIAL_N);
  if ("issues" in fin) problems.push(...fin.issues);
  const bad = [...new Set(d.sketches.flatMap((s) => badPaletteKeys(scenario, s)))];
  if (bad.length) problems.push(`palette keys that don't exist: ${bad.slice(0, 10).join(", ")}`);
  for (const f of d.facts) {
    if (f.actual === null) problems.push(`fact "${f.label}" applies to no patient (of() always returns null)`);
    else if (Math.abs(f.actual - f.target) > 0.05) problems.push(`fact "${f.label}" asked ${Math.round(f.target * 100)}%, got ${Math.round(f.actual * 100)}% in ${TRIAL_N} patients; use ctx.share(name, p) for it`);
  }
  if (!d.facts.length && !d.problems.some((p) => p.includes("facts")) && /%|\bhalf\b/i.test(scenario.text)) problems.push("`facts` is empty, but the description states a proportion (a % or \"half\"): add a fact for each");
  const distinct = new Set(d.firstNames).size;
  if (d.firstNames.length >= 300 && distinct < 240) problems.push(`only ${distinct} different full names in the first 300 patients: use longer given-name and family-name lists (at least 60 per sex and 120 family names) and pick them independently`);
  problems.push(...dateProblems(d.sketches));
  return problems;
}

/** Draws a cohort. A draw that doesn't fit the schema is repeated with another seed, at most 3 times. */
export async function runPopulation(code: string, scenario: Scenario, n: number, seed: number, timeoutMs?: number): Promise<{ sketches: Sketch[]; facts: Fact[] }> {
  let issues: string[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const s = (seed + attempt * 7919) >>> 0;
    const d = await draw(code, scenario, n, s, timeoutMs);
    const fin = finish(scenario, d.sketches, s, n);
    if ("sketches" in fin) return { sketches: fin.sketches, facts: d.facts };
    issues = fin.issues;
  }
  throw new Error(`The saved patient module keeps making patients that don't fit the schema: ${issues[0]}`);
}

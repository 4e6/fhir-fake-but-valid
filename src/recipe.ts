// Turns an IG nobody has seen before into a scenario: what to plan per patient, which codes to use, and the guide for writing FHIR.
import { z } from "zod";
import { config } from "./config.ts";
import { template } from "./generator.ts";
import { boundValueSets, describeProfile, localCodes, withExtensions, type CodeOptions, type Ig } from "./igPackage.ts";
import { completeJson } from "./llm/index.ts";
import { lookupDisplay } from "./palette.ts";
import type { Json, LlmBackend, PaletteEntry, Recipe, ScenarioConfig } from "./types.ts";

const recipeSchema = z.object({
  population: z.string(),
  palette: z.array(z.object({ key: z.string(), system: z.string(), code: z.string(), display: z.string(), valueSet: z.string() })),
  records: z.array(z.object({
    key: z.string(), type: z.string(), profile: z.string(), perPatient: z.string(),
    fields: z.array(z.object({ name: z.string(), type: z.enum(["string", "date", "number", "boolean", "code"]), description: z.string(), codes: z.array(z.string()) })),
  })),
});
export type RecipeAnswer = z.infer<typeof recipeSchema>;

const RESERVED = new Set(["id", "given", "family", "sex", "birthDate", "story", "mrn", "run"]);
const NAME = /^[a-z][A-Za-z0-9]*$/;

/** Everything wrong with the answer that code can see. */
export function recipeProblems(a: RecipeAnswer, chosen: { url: string; type: string }[]): string[] {
  const out: string[] = [];
  const palette = new Set(a.palette.map((p) => p.key));
  if (palette.size !== a.palette.length) out.push("Two palette entries have the same key");
  if (!/^N /.test(a.population)) out.push('`population` must start with "N "');
  const keys = new Set<string>();
  for (const r of a.records) {
    if (!NAME.test(r.key) || RESERVED.has(r.key) || keys.has(r.key)) out.push(`Record key "${r.key}" is reserved, repeated or not camelCase`);
    keys.add(r.key);
    if ((r.key === "patient") !== (r.type === "Patient")) out.push(`Record "${r.key}": the one Patient record, and only that, has the key "patient"`);
    const want = chosen.find((c) => c.url === r.profile);
    if (r.profile ? !want : r.key !== "patient") out.push(`Record "${r.key}": "${r.profile}" is not one of the chosen profiles`);
    if (want && want.type !== r.type) out.push(`Record "${r.key}": the profile is on ${want.type}, not ${r.type}`);
    const names = new Set<string>();
    for (const f of r.fields) {
      if (!NAME.test(f.name) || names.has(f.name)) out.push(`Field "${r.key}.${f.name}" is repeated or not camelCase`);
      names.add(f.name);
      if (f.type !== "code") continue;
      if (!f.codes.length) out.push(`Field "${r.key}.${f.name}" has type code but no codes`);
      for (const c of f.codes) if (!palette.has(c)) out.push(`Field "${r.key}.${f.name}" uses "${c}", which is not in the palette`);
    }
    if (r.key !== "patient" && !r.fields.length) out.push(`Record "${r.key}" has no fields`);
  }
  if (!keys.has("patient")) out.push('The record "patient" is missing');
  for (const c of chosen) {
    const n = a.records.filter((r) => r.profile === c.url).length;
    if (n !== 1) out.push(`The profile ${c.url} needs exactly one record, but has ${n}`);
  }
  return out;
}

/** The first codes of a ValueSet from the terminology server. */
async function expand(url: string): Promise<CodeOptions | undefined> {
  try {
    const res = await fetch(`${config.txUrl}/ValueSet/$expand?url=${encodeURIComponent(url)}&count=40`, { headers: { Accept: "application/fhir+json" }, signal: AbortSignal.timeout(20_000) });
    const vs: Json = await res.json();
    if (!res.ok || !vs.expansion) return undefined;
    const codes = (vs.expansion.contains ?? []).filter((c: Json) => c.code && !c.abstract).map((c: Json) => ({ system: c.system, code: c.code, display: c.display }));
    return { codes, ...(vs.expansion.total !== undefined ? { total: vs.expansion.total } : codes.length < 40 ? { total: codes.length } : {}) };
  } catch { return undefined; }
}

const inBatches = async <T, R>(items: T[], size: number, f: (x: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(f))));
  return out;
};

function codeText(url: string, o?: CodeOptions): string {
  if (!o) return `${url}\n  (its codes could not be listed)`;
  const all = o.total !== undefined && o.total <= o.codes.length;
  const list = o.codes.slice(0, 80).map((c) => `  ${c.system} | ${c.code} | ${c.display ?? ""}`);
  return `${url}\n  ${all && o.codes.length <= 80 ? "All its codes" : `${o.total ?? "Many"} codes in total; some of them`} (system | code | display):\n${list.join("\n")}`;
}

async function inValueSet(ig: Ig, url: string, system: string, code: string): Promise<boolean> {
  const local = localCodes(ig, url);
  if (local) return local.codes.some((c) => c.system === system && c.code === code);
  try {
    const q = new URLSearchParams({ url, system, code });
    const res = await fetch(`${config.txUrl}/ValueSet/$validate-code?${q}`, { headers: { Accept: "application/fhir+json" }, signal: AbortSignal.timeout(20_000) });
    const params: Json = await res.json();
    return params.parameter?.find((p: Json) => p.name === "result")?.valueBoolean !== false; // can't tell: the validator will
  } catch { return true; }
}

function localConcept(ig: Ig, system: string, code: string): { known: boolean; display?: string } {
  const cs = ig.get(system);
  if (cs?.resourceType !== "CodeSystem" || cs.content !== "complete" || !cs.concept) return { known: false };
  const find = (list: Json[]): Json | undefined => { for (const c of list) { const hit = c.code === code ? c : find(c.concept ?? []); if (hit) return hit; } return undefined; };
  return { known: true, display: find(cs.concept)?.display };
}

/** Replaces displays with the official ones; returns the keys of codes that don't exist or aren't allowed where they're used. */
export async function checkPalette(ig: Ig, palette: RecipeAnswer["palette"]): Promise<{ palette: PaletteEntry[]; bad: Map<string, string> }> {
  const bad = new Map<string, string>();
  const good = await inBatches(palette, config.serviceConcurrency, async (p): Promise<PaletteEntry | undefined> => {
    const local = localConcept(ig, p.system, p.code);
    const display = local.known ? local.display : await lookupDisplay(p.system, p.code);
    if (!display) { bad.set(p.key, `${p.system}|${p.code} does not exist`); return undefined; }
    if (p.valueSet && !(await inValueSet(ig, p.valueSet, p.system, p.code))) { bad.set(p.key, `${p.system}|${p.code} is not in ${p.valueSet}`); return undefined; }
    return { key: p.key, kind: "code", system: p.system, code: p.code, display };
  });
  return { palette: good.filter((p) => p !== undefined), bad };
}

export interface BuiltScenario { config: ScenarioConfig; text: string; guide: string; palette: PaletteEntry[]; recipe: Recipe }

/** One LLM call, with up to two retries when the answer doesn't hold up. */
export async function buildScenario(backend: LlmBackend, ig: Ig, o: { name: string; title: string; source: string; profiles: string[]; population: string }): Promise<BuiltScenario> {
  const chosen = o.profiles.map((u) => { const sd = ig.get(u); if (!sd) throw new Error(`The IG has no profile ${u}`); return { url: sd.url as string, type: sd.type as string }; });
  const profileText = withExtensions(ig, o.profiles).map((sd) => describeProfile(sd)).join("\n\n");
  const sets = boundValueSets(ig, o.profiles).slice(0, 40);
  const codes = (await inBatches(sets, config.serviceConcurrency, async (url) => codeText(url, localCodes(ig, url) ?? (await expand(url))))).join("\n\n") || "None.";

  const ask = `Implementation guide: ${o.title}\n\n# Chosen profiles\n${chosen.map((c) => `- ${c.type}: ${c.url}`).join("\n")}\n\n# Profiles and their extensions\n\n${profileText}\n\n# Code lists\n\n${codes}\n\n# The patients somebody wants\n${o.population || "Nothing particular."}`;
  const system = await template("ig-recipe.md");
  const jsonSchema = z.toJSONSchema(recipeSchema);
  let note = "";
  for (let attempt = 0; ; attempt++) {
    const raw = await completeJson(backend, { role: "planner", system, jsonSchema, maxTokens: config.maxTokens, user: ask + note });
    const parsed = recipeSchema.safeParse(raw);
    const problems = parsed.success ? recipeProblems(parsed.data, chosen) : [parsed.error.message.slice(0, 500)];
    let palette: PaletteEntry[] = [];
    if (parsed.success && !problems.length) {
      const checked = await checkPalette(ig, parsed.data.palette);
      palette = checked.palette;
      const dropped = checked.bad;
      // A wrong code can simply go, as long as its field keeps another one.
      const fields = parsed.data.records.flatMap((r) => r.fields.map((f) => ({ r, f }))).filter((x) => x.f.type === "code");
      for (const { r, f } of fields) {
        const left = f.codes.filter((c) => !dropped.has(c));
        if (!left.length) problems.push(`Field "${r.key}.${f.name}" has no usable code: ${f.codes.map((c) => dropped.get(c)).join("; ")}`);
        else f.codes = left;
      }
    }
    if (parsed.success && !problems.length) return finish(ig, o, parsed.data, palette, profileText, codes);
    if (attempt === 2) throw new Error(`Claude couldn't work out how to plan patients for this IG: ${problems.join("; ").slice(0, 600)}`);
    note = `\n\nYour previous answer had these problems; answer again without them:\n${problems.map((p) => `- ${p}`).join("\n")}`;
  }
}

async function finish(ig: Ig, o: { name: string; title: string; source: string; profiles: string[] }, a: RecipeAnswer, palette: PaletteEntry[], profileText: string, codes: string): Promise<BuiltScenario> {
  const records: Recipe["records"] = a.records.map(({ profile, ...r }) => ({ ...r, ...(profile ? { profile } : {}) }));
  const byType: Record<string, string[]> = {};
  for (const r of records) if (r.profile) (byType[r.type] ??= []).push(r.profile);
  const single = Object.entries(byType).filter(([, u]) => u.length === 1).map(([t, u]) => [t, u[0]!]);
  const multi = Object.entries(byType).filter(([, u]) => u.length > 1);
  const recordText = records.map((r) => {
    const where = r.key === "patient" ? "The Patient" : `Each item of \`${r.key}\` becomes one ${r.type}`;
    const fields = r.fields.map((f) => `  - \`${r.key === "patient" ? "patient." : ""}${f.name}\` (${f.type === "code" ? "palette key" : f.type}): ${f.description}`);
    return [`- ${where}. ${r.profile ? `Profile: \`${r.profile}\`` : "No meta.profile."}`, ...fields].join("\n");
  }).join("\n");
  return {
    text: a.population.trim(),
    palette,
    recipe: { records },
    guide: (await template("ig-guide.md")).replace("{{records}}", () => recordText).replace("{{profiles}}", () => profileText).replace("{{codes}}", () => codes),
    config: {
      name: o.name, title: o.title, systemPrompt: "guide.md", sketchSchema: "ig",
      profiles: Object.fromEntries(single), ...(multi.length ? { multiProfiles: Object.fromEntries(multi) } : {}),
      bannedExtensionSuffixes: ["us-core-race", "us-core-ethnicity", "us-core-birthsex", "us-core-individual-sex"],
      identifierSystem: "urn:oid:2.16.840.1.113883.19.5",
      aidboxPreload: [], igSource: o.source,
    },
  };
}

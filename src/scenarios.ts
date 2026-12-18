import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { config, ROOT } from "./config.ts";
import { loadPalette } from "./palette.ts";
import type { Bundle, Json, PaletteEntry, Recipe, ScenarioConfig, ValidationIssue } from "./types.ts";

export type Sketch = { id: string; given: string; family: string } & Record<string, Json>;

export interface Scenario {
  config: ScenarioConfig;
  text: string;
  systemPrompt: string;
  palette: PaletteEntry[];
  sketchListSchema: z.ZodType<{ patients: Sketch[] }>;
  /** Only for IGs added by the user (sketchSchema "ig"). */
  recipe?: Recipe;
}

const diabetesSketch = z.object({
  id: z.string(),
  given: z.string(),
  family: z.string(),
  sex: z.enum(["male", "female"]),
  birthDate: z.string(),
  city: z.string(),
  state: z.string(),
  conditions: z.array(z.object({ key: z.string(), onset: z.string(), status: z.enum(["active", "resolved"]) })),
  labs: z.array(z.object({ key: z.string(), date: z.string(), value: z.number() })),
  story: z.string(),
});

const chileSketch = z.object({
  id: z.string(),
  given: z.string(),
  family: z.string(),
  prefix: z.string(),
  sexoBiologicoCode: z.string(),
  identidadGeneroCode: z.string(),
  birthDate: z.string(),
  run: z.string(),
  phone: z.string(),
  city: z.string(),
});

const schemas: Record<string, z.ZodType<Json>> = { diabetes: diabetesSketch, chile: chileSketch };

/** The sketch schema for an IG added by the user. */
export function recipeSchema(recipe: Recipe): z.ZodType<Json> {
  const shape: Record<string, z.ZodType> = {
    id: z.string(), given: z.string(), family: z.string(), sex: z.enum(["male", "female"]), birthDate: z.string(), story: z.string(),
  };
  for (const r of recipe.records) {
    const item = z.object(Object.fromEntries(r.fields.map((f) => [f.name, (
      f.type === "number" ? z.number() : f.type === "boolean" ? z.boolean() : f.type === "code" ? z.enum(f.codes as [string, ...string[]]) : z.string()
    ).describe(f.description)])));
    if (r.key === "patient") { if (r.fields.length) shape.patient = item; }
    else shape[r.key] = z.array(item).describe(`Per patient: ${r.perPatient}`);
  }
  return z.object(shape);
}

const recipeItems = (r: Recipe["records"][number], sketch: Sketch): Json[] =>
  r.key === "patient" ? (sketch.patient ? [sketch.patient] : []) : (sketch[r.key] ?? []);

const incomplete = (message: string, expression: string): ValidationIssue => ({ severity: "error", messageId: "LOCAL_incomplete", message, expression });

/** Counts by profile, not type: an IG can have several profiles on one type, and a resource without a profile isn't checked against any. */
function checkRecipe(scenario: Scenario, sketch: Sketch, entries: Json[]): ValidationIssue[] {
  const has = (e: Json, url: string) => [e?.resource?.meta?.profile ?? []].flat().some((p: Json) => String(p).split("|")[0] === url);
  const out = scenario.recipe!.records.flatMap((r) => {
    const want = r.key === "patient" ? 1 : recipeItems(r, sketch).length;
    const got = entries.filter((e) => (r.profile ? has(e, r.profile) : e?.resource?.resourceType === r.type)).length;
    return got === want ? [] : [incomplete(`The sketch needs exactly ${want} ${r.type} resource(s)${r.profile ? ` with meta.profile ${r.profile}` : ""}, but the Bundle has ${got}`, `Bundle.entry.resource.ofType(${r.type})`)];
  });
  entries.forEach((e, i) => {
    const urls = scenario.config.multiProfiles?.[e?.resource?.resourceType];
    if (urls && !urls.some((u) => has(e, u))) out.push(incomplete(`This ${e.resource.resourceType} needs one of these in meta.profile: ${urls.join(", ")}`, `Bundle.entry[${i}].resource.meta.profile`));
  });
  return out;
}

/** The palette entries the sketch refers to. */
export function sketchPalette(scenario: Scenario, sketch: Sketch): PaletteEntry[] {
  const keys = new Set<string>();
  if (scenario.config.sketchSchema === "chile") {
    // The two Chilean code systems share code values, so the key prefix tells them apart.
    keys.add(`sexo-${sketch.sexoBiologicoCode}`);
    keys.add(`genero-${sketch.identidadGeneroCode}`);
  } else if (scenario.recipe) {
    for (const r of scenario.recipe.records) {
      for (const item of recipeItems(r, sketch)) for (const f of r.fields) if (f.type === "code") keys.add(item?.[f.name]);
    }
  } else {
    for (const c of sketch.conditions ?? []) keys.add(c.key);
    for (const l of sketch.labs ?? []) keys.add(l.key);
  }
  return scenario.palette.filter((p) => keys.has(p.key));
}

/** An empty or shrunken Bundle is valid FHIR, so the validator alone would pass it: every planned resource must be there. */
export function checkCompleteness(scenario: Scenario, sketch: Sketch, bundle: Bundle): ValidationIssue[] {
  if (scenario.recipe) return checkRecipe(scenario, sketch, Array.isArray(bundle?.entry) ? bundle.entry : []);
  const want: Record<string, number> = { Patient: 1 };
  if (scenario.config.sketchSchema === "diabetes") {
    want.Condition = (sketch.conditions ?? []).length;
    want.Observation = (sketch.labs ?? []).length;
  }
  const entries = Array.isArray(bundle?.entry) ? bundle.entry : [];
  return Object.entries(want).flatMap(([type, n]) => {
    const got = entries.filter((e) => e?.resource?.resourceType === type).length;
    return got === n ? [] : [{
      severity: "error" as const,
      messageId: "LOCAL_incomplete",
      message: `The sketch needs exactly ${n} ${type} resource(s), but the Bundle has ${got}`,
      expression: `Bundle.entry.resource.ofType(${type})`,
    }];
  });
}

/** Palette references in the sketch that the palette doesn't have. */
export function badPaletteKeys(scenario: Scenario, sketch: Sketch): string[] {
  if (scenario.recipe) return []; // its schema lists the allowed keys
  const have = new Set(scenario.palette.map((p) => p.key));
  if (scenario.config.sketchSchema === "chile") {
    return [`sexo-${sketch.sexoBiologicoCode}`, `genero-${sketch.identidadGeneroCode}`].filter((k) => !have.has(k));
  }
  const bad = [...(sketch.conditions ?? []), ...(sketch.labs ?? [])].map((x: Json) => x.key).filter((k: string) => !have.has(k));
  return [...new Set<string>(bad)];
}

/** Drops conditions and labs with unknown keys. Chilean codes can't be dropped; the caller decides. */
export function dropBadKeys(scenario: Scenario, sketch: Sketch): Sketch {
  if (scenario.recipe || scenario.config.sketchSchema === "chile") return sketch;
  const have = new Set(scenario.palette.map((p) => p.key));
  return {
    ...sketch,
    conditions: (sketch.conditions ?? []).filter((c: Json) => have.has(c.key)),
    labs: (sketch.labs ?? []).filter((l: Json) => have.has(l.key)),
  };
}

const builtInDir = (name: string) => join(ROOT, "scenarios", name);
const hasScenario = (dir: string) => existsSync(join(dir, "scenario.json"));

async function scenariosIn(parent: string): Promise<{ name: string; title: string }[]> {
  if (!existsSync(parent)) return [];
  const out: { name: string; title: string }[] = [];
  for (const d of await readdir(parent, { withFileTypes: true })) {
    if (d.isDirectory() && hasScenario(join(parent, d.name))) out.push({ name: d.name, title: (await Bun.file(join(parent, d.name, "scenario.json")).json()).title });
  }
  return out;
}

/** The scenarios in the repo; "bun run validator" starts with their IGs. */
export async function listBuiltIn(): Promise<{ name: string; title: string }[]> {
  return (await scenariosIn(join(ROOT, "scenarios")))
    .sort((a, b) => (a.name === "diabetes" ? -1 : b.name === "diabetes" ? 1 : a.name.localeCompare(b.name)));
}

/** Built-in scenarios first, then the IGs the user added. */
export async function listScenarios(): Promise<{ name: string; title: string }[]> {
  return [...(await listBuiltIn()), ...(await scenariosIn(config.igsDir))];
}

export async function loadScenario(name: string): Promise<Scenario> {
  if (!(await listScenarios()).some((s) => s.name === name)) throw new Error(`Unknown scenario "${name}"`);
  const builtIn = hasScenario(builtInDir(name));
  const dir = builtIn ? builtInDir(name) : join(config.igsDir, name);
  const cfg = (await Bun.file(join(dir, "scenario.json")).json()) as ScenarioConfig;
  const recipe = builtIn ? undefined : ((await Bun.file(join(dir, "recipe.json")).json()) as Recipe);
  const item = recipe ? recipeSchema(recipe) : schemas[cfg.sketchSchema];
  if (!item) throw new Error(`No sketch schema "${cfg.sketchSchema}"`);
  return {
    config: cfg,
    text: (await Bun.file(join(dir, "scenario.md")).text()).trim(),
    systemPrompt: await Bun.file(builtIn ? join(ROOT, cfg.systemPrompt) : join(dir, "guide.md")).text(),
    palette: builtIn ? await loadPalette(name) : await Bun.file(join(dir, "palette.json")).json(),
    sketchListSchema: z.object({ patients: z.array(item) }) as unknown as Scenario["sketchListSchema"],
    ...(recipe ? { recipe } : {}),
  };
}

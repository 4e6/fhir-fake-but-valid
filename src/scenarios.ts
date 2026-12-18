import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ROOT } from "./config.ts";
import { loadPalette } from "./palette.ts";
import type { Bundle, Json, PaletteEntry, ScenarioConfig, ValidationIssue } from "./types.ts";

export type Sketch = { id: string; given: string; family: string } & Record<string, Json>;

export interface Scenario {
  config: ScenarioConfig;
  text: string;
  systemPrompt: string;
  palette: PaletteEntry[];
  sketchListSchema: z.ZodType<{ patients: Sketch[] }>;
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

/** The palette entries the sketch refers to. */
export function sketchPalette(scenario: Scenario, sketch: Sketch): PaletteEntry[] {
  const keys = new Set<string>();
  if (scenario.config.sketchSchema === "chile") {
    // The two Chilean code systems share code values, so the key prefix tells them apart.
    keys.add(`sexo-${sketch.sexoBiologicoCode}`);
    keys.add(`genero-${sketch.identidadGeneroCode}`);
  } else {
    for (const c of sketch.conditions ?? []) keys.add(c.key);
    for (const l of sketch.labs ?? []) keys.add(l.key);
  }
  return scenario.palette.filter((p) => keys.has(p.key));
}

/** An empty or shrunken Bundle is valid FHIR, so the validator alone would pass it: every planned resource must be there. */
export function checkCompleteness(scenario: Scenario, sketch: Sketch, bundle: Bundle): ValidationIssue[] {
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
  const have = new Set(scenario.palette.map((p) => p.key));
  if (scenario.config.sketchSchema === "chile") {
    return [`sexo-${sketch.sexoBiologicoCode}`, `genero-${sketch.identidadGeneroCode}`].filter((k) => !have.has(k));
  }
  const bad = [...(sketch.conditions ?? []), ...(sketch.labs ?? [])].map((x: Json) => x.key).filter((k: string) => !have.has(k));
  return [...new Set<string>(bad)];
}

/** Drops conditions and labs with unknown keys. Chilean codes can't be dropped; the caller decides. */
export function dropBadKeys(scenario: Scenario, sketch: Sketch): Sketch {
  if (scenario.config.sketchSchema === "chile") return sketch;
  const have = new Set(scenario.palette.map((p) => p.key));
  return {
    ...sketch,
    conditions: (sketch.conditions ?? []).filter((c: Json) => have.has(c.key)),
    labs: (sketch.labs ?? []).filter((l: Json) => have.has(l.key)),
  };
}

export async function listScenarios(): Promise<{ name: string; title: string }[]> {
  const out: { name: string; title: string }[] = [];
  for (const d of await readdir(join(ROOT, "scenarios"), { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = Bun.file(join(ROOT, "scenarios", d.name, "scenario.json"));
    if (await f.exists()) out.push({ name: d.name, title: (await f.json()).title });
  }
  return out.sort((a, b) => (a.name === "diabetes" ? -1 : b.name === "diabetes" ? 1 : a.name.localeCompare(b.name)));
}

export async function loadScenario(name: string): Promise<Scenario> {
  if (!(await listScenarios()).some((s) => s.name === name)) throw new Error(`Unknown scenario "${name}"`);
  const dir = join(ROOT, "scenarios", name);
  const cfg = (await Bun.file(join(dir, "scenario.json")).json()) as ScenarioConfig;
  const item = schemas[cfg.sketchSchema];
  if (!item) throw new Error(`No sketch schema "${cfg.sketchSchema}"`);
  return {
    config: cfg,
    text: (await Bun.file(join(dir, "scenario.md")).text()).trim(),
    systemPrompt: await Bun.file(join(ROOT, cfg.systemPrompt)).text(),
    palette: await loadPalette(name),
    sketchListSchema: z.object({ patients: z.array(item) }) as unknown as Scenario["sketchListSchema"],
  };
}

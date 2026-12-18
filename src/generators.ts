// Generators the user's agent saved over MCP: named, versioned, never overwritten. Beside them, "default" is the pair instant
// mode saved for the scenario: readable and runnable from here, never writable, so an agent can't break the demo.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import { generatorKey } from "./generatorCache.ts";
import type { Fact } from "./population.ts";
import type { Scenario } from "./scenarios.ts";

export const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SCENARIO = /^[A-Za-z0-9_-]+$/;

export interface NamedGenerator {
  name: string; version: number; description: string; population: string; builder: string; savedAt: string;
  /** generatorKey(scenario) when it was saved: if it no longer matches, the scenario or the app's code changed since. */
  key: string;
  trial: { problems: string[]; facts: Fact[]; factsFromPatients?: number };
  /** Where the code is on disk, for the agent's own tools. */
  files: { population: string; builder: string };
}

const scenarioDir = (scenario: string) => {
  if (!SCENARIO.test(scenario)) throw new Error("bad scenario name");
  return join(config.generatorsDir, scenario);
};
const nameDir = (scenario: string, name: string) => {
  if (!NAME.test(name)) throw new Error("A generator name uses lowercase letters, digits and dashes, starts with a letter or digit and has at most 41 characters");
  return join(scenarioDir(scenario), "named", name);
};

export function versionsOf(scenario: string, name: string): number[] {
  const dir = nameDir(scenario, name);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((f) => /^v(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
}

export function namesOf(scenario: string): string[] {
  const dir = join(scenarioDir(scenario), "named");
  return existsSync(dir) ? readdirSync(dir).filter((n) => NAME.test(n) && versionsOf(scenario, n).length) : [];
}

/** The code of `name` (newest version unless one is given), or a sentence saying what is missing. */
export function readGenerator(scenario: string, name: string, version?: number): NamedGenerator | string {
  if (name === "default") {
    if (version !== undefined && version !== 1) return `"default" has only version 1, not ${version}.`;
    const f = join(scenarioDir(scenario), "saved.json");
    if (!existsSync(f)) return `There is no "default" generator for ${scenario} yet: the app's instant mode hasn't saved one. Write one yourself with get_authoring_guide, then save_generator.`;
    const g = JSON.parse(readFileSync(f, "utf8"));
    // Copies beside it, so the agent can read them with its own tools like any other version.
    const files = { population: join(scenarioDir(scenario), "default.population.mjs"), builder: join(scenarioDir(scenario), "default.builder.mjs") };
    writeFileSync(files.population, g.population); writeFileSync(files.builder, g.builder);
    return { name, version: 1, description: "The pair of functions the app's instant mode saved for this scenario (read-only here).", population: g.population, builder: g.builder, savedAt: g.savedAt, key: g.key, trial: { problems: [], facts: [] }, files };
  }
  const have = versionsOf(scenario, name);
  if (!have.length) return `There is no generator "${name}" for ${scenario}.${namesOf(scenario).length ? ` Saved names: ${namesOf(scenario).join(", ")}.` : ""} Use "default" or save one with save_generator.`;
  const v = version ?? have[have.length - 1]!;
  if (!have.includes(v)) return `Generator "${name}" has versions ${have.join(", ")}, not ${v}.`;
  const base = join(nameDir(scenario, name), `v${v}`);
  const g = JSON.parse(readFileSync(`${base}.json`, "utf8"));
  return { ...g, population: readFileSync(`${base}.population.mjs`, "utf8"), builder: readFileSync(`${base}.builder.mjs`, "utf8"), files: { population: `${base}.population.mjs`, builder: `${base}.builder.mjs` } };
}

/** True when the scenario or the app changed since the generator was saved. */
export async function isStale(g: NamedGenerator, scenario: Scenario): Promise<boolean> {
  return g.key !== (await generatorKey(scenario));
}

/** Saves a new version; an existing version is never touched (a file that exists makes the write fail, and the next number is tried). */
export async function writeGenerator(scenario: Scenario, name: string, g: { description: string; population: string; builder: string; trial: NamedGenerator["trial"] }): Promise<NamedGenerator> {
  const sc = scenario.config.name;
  if (name === "default") throw new Error('"default" is the pair the app saved and can\'t be changed here; choose another name');
  const dir = nameDir(sc, name);
  mkdirSync(dir, { recursive: true });
  const key = await generatorKey(scenario);
  for (let version = (versionsOf(sc, name).pop() ?? 0) + 1; ; version++) {
    const base = join(dir, `v${version}`);
    const record = { name, version, description: g.description, savedAt: new Date().toISOString(), key, trial: g.trial };
    try { writeFileSync(`${base}.json`, JSON.stringify(record, null, 2), { flag: "wx" }); }
    catch (e) { if ((e as { code?: string }).code === "EEXIST") continue; throw e; }
    writeFileSync(`${base}.population.mjs`, g.population);
    writeFileSync(`${base}.builder.mjs`, g.builder);
    return { ...record, population: g.population, builder: g.builder, files: { population: `${base}.population.mjs`, builder: `${base}.builder.mjs` } };
  }
}

/** Applies one edit: old_text must occur exactly once, so an edit can't land in the wrong place. */
export function applyEdit(code: string, e: { old_text: string; new_text: string }, label: string): string {
  if (!e.old_text) throw new Error(`${label}: old_text is empty`);
  const at = code.indexOf(e.old_text);
  if (at < 0) throw new Error(`${label}: old_text was not found. Copy it exactly from get_generator (with include_code), including spaces.`);
  if (code.indexOf(e.old_text, at + 1) >= 0) throw new Error(`${label}: old_text occurs more than once. Add surrounding lines so it matches in one place only.`);
  return code.slice(0, at) + e.new_text + code.slice(at + e.old_text.length);
}

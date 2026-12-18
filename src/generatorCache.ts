// "instant" mode, part 2: the pair of functions Claude wrote for a scenario, kept on disk and reused until something they depend on changes.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config.ts";
import { sketchSchemaText } from "./population.ts";
import type { Scenario } from "./scenarios.ts";

/** Bump by hand when the sandbox runner or the `ctx` API changes: saved functions were written against the old one. */
export const FUNCTIONS_VERSION = 1;
const PROMPTS = ["codegen-user.md", "codegen-repair-user.md", "population-user.md", "population-repair-user.md"];

export interface SavedGenerator { key: string; population: string; builder: string; savedAt: string }

/** Everything the two functions were written from: a change in any of it means they may be wrong now. */
export async function generatorKey(scenario: Scenario): Promise<string> {
  const h = new Bun.CryptoHasher("sha256");
  const part = (x: string) => h.update(`${x.length}:${x}`);
  part(String(FUNCTIONS_VERSION));
  part(scenario.text); part(scenario.systemPrompt);
  part(JSON.stringify(scenario.palette)); part(JSON.stringify(sketchSchemaText(scenario)));
  for (const f of PROMPTS) part(await Bun.file(join(ROOT, "prompts", f)).text());
  return h.digest("hex");
}

const fileOf = (scenario: Scenario, dir: string) => join(dir, scenario.config.name.replace(/[^A-Za-z0-9_-]/g, "_"), "saved.json");

/** Drops a saved pair that turned out to be faulty, so the next run writes a new one. */
export async function forgetGenerator(scenario: Scenario, dir = config.generatorsDir): Promise<void> {
  rmSync(fileOf(scenario, dir), { force: true });
}

/** The saved pair, or undefined when there is none, it is unreadable, or it was written for something else. */
export async function loadGenerator(scenario: Scenario, dir = config.generatorsDir): Promise<SavedGenerator | undefined> {
  try {
    const f = fileOf(scenario, dir);
    if (!existsSync(f)) return undefined;
    const g = JSON.parse(readFileSync(f, "utf8"));
    if (typeof g?.population !== "string" || typeof g.builder !== "string" || g.key !== (await generatorKey(scenario))) return undefined;
    return g;
  } catch { return undefined; }
}

export async function saveGenerator(scenario: Scenario, g: { population: string; builder: string }, dir = config.generatorsDir): Promise<void> {
  const f = fileOf(scenario, dir);
  mkdirSync(join(f, ".."), { recursive: true });
  const tmp = `${f}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ key: await generatorKey(scenario), ...g, savedAt: new Date().toISOString() }, null, 2));
  renameSync(tmp, f); // a reader sees the old file or the new one, never half of it
}

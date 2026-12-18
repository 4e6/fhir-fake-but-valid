import { join } from "node:path";
import { config, ROOT } from "./config.ts";
import { completeJson } from "./llm/index.ts";
import { sketchPalette, type Scenario, type Sketch } from "./scenarios.ts";
import type { Bundle, GeneratorMode, LlmBackend } from "./types.ts";

const templates = new Map<string, string>();
export async function template(name: string): Promise<string> {
  let t = templates.get(name);
  if (t === undefined) templates.set(name, (t = await Bun.file(join(ROOT, "prompts", name)).text()));
  return t;
}

export function checkBundle(b: any): Bundle {
  if (!b || typeof b !== "object" || !Array.isArray(b.entry)) throw new Error("The model's answer is not a Bundle with an entry array");
  return b as Bundle;
}

const MEMORY_SYSTEM = "You write synthetic FHIR R4 test data. Output only JSON.";

export async function generateBundle(backend: LlmBackend, scenario: Scenario, sketch: Sketch, mode: GeneratorMode = "guided"): Promise<Bundle> {
  if (mode === "memory") {
    const profiles = [
      ...Object.entries(scenario.config.profiles),
      ...Object.entries(scenario.config.multiProfiles ?? {}).flatMap(([type, urls]) => urls.map((u) => [type, u])),
    ].map(([type, url]) => `- ${type}: ${url}`).join("\n");
    const user = (await template("memory-user.md"))
      .replace("{{title}}", () => scenario.config.title)
      .replace("{{profiles}}", () => profiles)
      .replace("{{sketch}}", () => JSON.stringify(sketch, null, 1));
    return checkBundle(await completeJson(backend, { role: "generator", system: MEMORY_SYSTEM, user, maxTokens: config.maxTokens }));
  }
  const user = (await template("generator-user.md"))
    .replace("{{sketch}}", () => JSON.stringify(sketch, null, 1))
    .replace("{{palette}}", () => JSON.stringify(sketchPalette(scenario, sketch), null, 1));
  const json = await completeJson(backend, { role: "generator", system: scenario.systemPrompt, user, maxTokens: config.maxTokens });
  return checkBundle(json);
}

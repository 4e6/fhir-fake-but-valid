import { config } from "./config.ts";
import { checkBundle, template } from "./generator.ts";
import { completeJson } from "./llm/index.ts";
import type { Scenario } from "./scenarios.ts";
import type { Bundle, LlmBackend, ValidationIssue } from "./types.ts";

export async function repairBundle(backend: LlmBackend, scenario: Scenario, bundle: Bundle, issues: ValidationIssue[]): Promise<Bundle> {
  const lines = [...new Set(issues.filter((i) => i.severity === "error" || i.severity === "fatal").map((i) => `${i.expression}: ${i.message}`))];
  const user = (await template("repairer-user.md"))
    .replace("{{bundle}}", () => JSON.stringify(bundle))
    .replace("{{errors}}", () => lines.join("\n"));
  const json = await completeJson(backend, { role: "repairer", system: scenario.systemPrompt, user, maxTokens: config.maxTokens });
  return checkBundle(json);
}

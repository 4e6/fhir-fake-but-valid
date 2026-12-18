import type { Json, LlmBackend, LlmRequest } from "../types.ts";

export class RefusalError extends Error {}

/** Strips a Markdown code fence or surrounding prose, then parses. Throws on bad JSON. */
export function extractJson(text: string): Json {
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/i);
  if (fence) s = fence[1]!.trim();
  try {
    return JSON.parse(s);
  } catch (e) {
    // Prose around the JSON: take from the first brace/bracket to the last matching one.
    const start = s.search(/[{[]/);
    const end = Math.max(s.lastIndexOf("}"), s.lastIndexOf("]"));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch {}
    }
    throw new Error(`Invalid JSON: ${(e as Error).message}`);
  }
}

/** One call, JSON out. Retries once on a parse failure and once on max_tokens; refusal throws. */
export async function completeJson(backend: LlmBackend, req: LlmRequest): Promise<Json> {
  let user = req.user;
  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await backend.complete({ ...req, user });
    if (res.stopReason === "refusal") throw new RefusalError(`The model refused (${req.role}): ${res.text.slice(0, 300)}`);
    if (res.json !== undefined && res.stopReason !== "max_tokens") return res.json;
    if (res.stopReason === "max_tokens") {
      lastErr = "output hit the token limit";
      user = `${req.user}\n\nYour previous answer was cut off at the token limit. Answer again, more compactly, with the JSON only.`;
      continue;
    }
    try {
      return extractJson(res.text);
    } catch (e) {
      lastErr = (e as Error).message;
      user = `${req.user}\n\nYour previous answer was not valid JSON (${lastErr}). Answer again with valid JSON only.`;
    }
  }
  throw new Error(`No valid JSON from the model (${req.role}): ${lastErr}`);
}

export interface SelectDeps {
  env?: Record<string, string | undefined>;
  /** Returns true when the `claude` CLI is usable. */
  probeClaude?: () => Promise<boolean>;
}

export async function selectBackend(deps: SelectDeps = {}): Promise<LlmBackend> {
  const env = deps.env ?? process.env;
  const choice = env.LLM_BACKEND ?? "auto";
  if (choice === "api") throw new Error("LLM_BACKEND=api is not supported. To use an API key, set FBV_ANTHROPIC_API_KEY; calls still go through the `claude` CLI.");
  if (choice !== "auto" && choice !== "claude-code") throw new Error(`Unknown LLM_BACKEND "${choice}": use claude-code or auto.`);
  const { claudeCodeBackend, probeClaude } = await import("./claudeCode.ts");
  if (!(await (deps.probeClaude ?? probeClaude)())) {
    throw new Error("No LLM backend available: the `claude` CLI was not found on PATH. Install Claude Code and log in.");
  }
  return claudeCodeBackend();
}

import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../config.ts";
import type { LlmBackend, LlmRequest, LlmResponse } from "../types.ts";

const DROP_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE", "CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT"];
// CLAUDE_CODE_* marks a nested session, except these, which carry auth or the config location.
const KEEP_CLAUDE_CODE = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_SCOPES"]);

export function cleanEnv(base: Record<string, string | undefined>, maxTokens: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || DROP_ENV.includes(k)) continue;
    if (k.startsWith("CLAUDE_CODE_") && !KEEP_CLAUDE_CODE.has(k)) continue;
    out[k] = v;
  }
  out.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
  return out;
}

/** Pure: the command line and environment for one call. */
export function buildCommand(
  req: LlmRequest,
  files: { systemFile: string; mcpFile: string },
  baseEnv: Record<string, string | undefined> = process.env,
): { argv: string[]; env: Record<string, string> } {
  const argv = [
    "claude", "-p", "--output-format", "json", "--no-session-persistence",
    "--model", config.models[req.role], "--effort", config.effort[req.role],
    "--tools", "", "--strict-mcp-config", "--mcp-config", files.mcpFile,
    "--setting-sources", "", "--disable-slash-commands",
    "--system-prompt-file", files.systemFile,
  ];
  if (req.jsonSchema) {
    // claude rejects the "$schema" key z.toJSONSchema adds (it can't resolve the 2020-12 meta-schema).
    const { $schema: _drop, ...schema } = req.jsonSchema as Record<string, unknown>;
    argv.push("--json-schema", JSON.stringify(schema));
  }
  return { argv, env: cleanEnv(baseEnv, req.maxTokens) };
}

/** Parses the JSON object `claude -p --output-format json` prints. Throws on a failed call. */
export function parseStdout(stdout: string): LlmResponse {
  let o: any;
  try {
    o = JSON.parse(stdout);
  } catch {
    throw new Error(`claude printed non-JSON output: ${stdout.slice(0, 500)}`);
  }
  if (Array.isArray(o)) o = o.findLast((x) => x?.type === "result") ?? o.at(-1);
  const text = typeof o?.result === "string" ? o.result : "";
  if (o?.is_error) throw new Error(`claude reported an error (${o.subtype ?? "?"}): ${text.slice(0, 1000)}`);
  const u = o?.usage ?? {};
  let stopReason: string = o?.stop_reason ?? "end_turn";
  if (stopReason === "tool_use" && o.structured_output !== undefined) stopReason = "end_turn";
  return {
    text,
    json: o?.structured_output ?? undefined,
    stopReason,
    usage: {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
      costUsd: o?.total_cost_usd,
    },
  };
}

export async function probeClaude(): Promise<boolean> {
  try {
    const p = Bun.spawn(["claude", "--version"], { stdout: "pipe", stderr: "pipe" });
    await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return (await p.exited) === 0;
  } catch {
    return false;
  }
}

export function claudeCodeBackend(): LlmBackend {
  const dir = mkdtempSync(join(tmpdir(), "fbv-claude-"));
  const mcpFile = join(dir, "empty-mcp.json");
  writeFileSync(mcpFile, '{"mcpServers":{}}');
  const cwd = join(dir, "cwd");
  Bun.spawnSync(["mkdir", "-p", cwd]);
  const systemFiles = new Map<string, string>();
  const systemFile = (text: string) => {
    const h = createHash("sha1").update(text).digest("hex");
    let f = systemFiles.get(h);
    if (!f) {
      f = join(dir, `system-${h.slice(0, 12)}.md`);
      if (!existsSync(f)) writeFileSync(f, text);
      systemFiles.set(h, f);
    }
    return f;
  };

  async function once(req: LlmRequest): Promise<LlmResponse> {
    const { argv, env } = buildCommand(req, { systemFile: systemFile(req.system), mcpFile });
    const proc = Bun.spawn(argv, { cwd, env, stdin: new Blob([req.user]), stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill(); }, config.llmTimeoutMs);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) throw new Error(`claude timed out after ${config.llmTimeoutMs / 1000}s`);
      if (code !== 0) {
        // A usage-limit or auth message may be in the JSON result rather than stderr.
        let detail = stdout.slice(0, 1000);
        try { detail = JSON.parse(stdout).result ?? detail; } catch {}
        throw new Error(`claude exited with code ${code}: ${stderr.trim().slice(0, 1000)} ${String(detail).trim()}`.trim());
      }
      return parseStdout(stdout);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    name: "claude-code",
    async complete(req) {
      try {
        return await once(req);
      } catch (e) {
        console.error(`claude call failed (${req.role}), retrying once: ${(e as Error).message.slice(0, 200)}`);
        return await once(req);
      }
    },
  };
}

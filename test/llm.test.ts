import { describe, expect, test } from "bun:test";
import { buildCommand, failureText, ownCredential, parseStdout } from "../src/llm/claudeCode.ts";
import { completeJson, extractJson, RefusalError, selectBackend } from "../src/llm/index.ts";
import type { LlmBackend, LlmRequest, LlmResponse } from "../src/types.ts";

const fx = (n: string) => Bun.file(new URL(`./fixtures/${n}`, import.meta.url)).text();
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const req: LlmRequest = { role: "generator", system: "s", user: "u", maxTokens: 1234 };

function mock(replies: Partial<LlmResponse>[]): LlmBackend & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    name: "claude-code",
    calls,
    async complete(r) {
      calls.push(r);
      return { text: "", stopReason: "end_turn", usage, ...replies[calls.length - 1]! };
    },
  };
}

describe("extractJson", () => {
  test("plain, fenced, and surrounded by prose", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Here you go:\n```\n{"a":[1]}\n```\nDone.')).toEqual({ a: [1] });
    expect(extractJson('Sure! {"a":2} hope that helps')).toEqual({ a: 2 });
  });
  test("throws on bad JSON", () => {
    expect(() => extractJson("not json")).toThrow();
    expect(() => extractJson('{"a":')).toThrow();
  });
});

describe("completeJson", () => {
  test("retries once on bad JSON, with the error appended", async () => {
    const b = mock([{ text: "oops {" }, { text: '{"ok":true}' }]);
    expect(await completeJson(b, req)).toEqual({ ok: true });
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1]!.user).toContain("not valid JSON");
  });
  test("fails after a second bad answer", async () => {
    const b = mock([{ text: "x" }, { text: "y" }]);
    await expect(completeJson(b, req)).rejects.toThrow(/No valid JSON/);
  });
  test("retries on max_tokens asking for compact output", async () => {
    const b = mock([{ text: "{", stopReason: "max_tokens" }, { text: "{}" }]);
    await completeJson(b, req);
    expect(b.calls[1]!.user).toContain("more compactly");
  });
  test("refusal throws RefusalError without retry", async () => {
    const b = mock([{ text: "no", stopReason: "refusal" }]);
    await expect(completeJson(b, req)).rejects.toBeInstanceOf(RefusalError);
    expect(b.calls).toHaveLength(1);
  });
  test("structured output is used as is", async () => {
    const b = mock([{ json: { patients: [] } }]);
    expect(await completeJson(b, req)).toEqual({ patients: [] });
  });
});

describe("claude-code backend", () => {
  const env = {
    PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", ANTHROPIC_PROFILE: "p",
    CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", CLAUDE_CODE_OAUTH_TOKEN: "keep", ANTHROPIC_BASE_URL: "u",
  };
  const files = { systemFile: "/tmp/s.md", mcpFile: "/tmp/m.json" };

  test("env: no API credentials, no nested-session markers, max tokens set", () => {
    const { env: e } = buildCommand(req, files, env);
    expect(Object.keys(e).filter((k) => /ANTHROPIC_(API_KEY|AUTH_TOKEN|PROFILE)/.test(k))).toEqual([]);
    expect(e.CLAUDECODE).toBeUndefined();
    expect(e.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(e.CLAUDE_CODE_OAUTH_TOKEN).toBe("keep");
    expect(e.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("1234");
    expect(e.PATH).toBe("/bin");
  });
  test("env: the app's own API key is passed on, and only one credential", () => {
    const own = { ...env, FBV_ANTHROPIC_API_KEY: " app-key\n", CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "r" };
    const creds = (e: Record<string, string>) => Object.fromEntries(Object.entries(e).filter(([k]) => /KEY|TOKEN$/.test(k)));
    expect(creds(buildCommand(req, files, own).env)).toEqual({ ANTHROPIC_API_KEY: "app-key" });
    expect(buildCommand(req, files, own).env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect([ownCredential(own), ownCredential(env), ownCredential({ ANTHROPIC_API_KEY: "k", FBV_ANTHROPIC_API_KEY: " " })]).toEqual(["api_key", "token", undefined]);
    // As left empty in the example files.
    expect(creds(buildCommand(req, files, { ...env, FBV_ANTHROPIC_API_KEY: "" }).env)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "keep" });
    expect(creds(buildCommand(req, files, { FBV_ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" }).env)).toEqual({});
  });
  test("argv: lean flags, system prompt file, schema without $schema", () => {
    const { argv } = buildCommand({ ...req, role: "planner", jsonSchema: { $schema: "x", type: "object" } }, files, env);
    expect(argv.slice(0, 3)).toEqual(["claude", "-p", "--output-format"]);
    expect(argv).toContain("--no-session-persistence");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv[argv.indexOf("--system-prompt-file") + 1]).toBe("/tmp/s.md");
    expect(argv).not.toContain("--bare");
    expect(JSON.parse(argv[argv.indexOf("--json-schema") + 1]!)).toEqual({ type: "object" });
    expect(buildCommand(req, files, env).argv).not.toContain("--json-schema");
  });
  test("a failed call's reason comes from the result, not from notices on stderr", () => {
    expect(failureText('{"is_error":true,"result":"Invalid API key"}', "⚠ connectors are disabled")).toBe("Invalid API key");
    expect(failureText("", "boom")).toBe("boom");
    expect(failureText('{"is_error":true}', "boom")).toContain("boom");
  });
  test("parses text, structured and error stdout", async () => {
    const t = parseStdout(await fx("claude-stdout.json"));
    expect(extractJson(t.text).resourceType).toBe("Bundle");
    expect(t.usage).toMatchObject({ input: 6, output: 210, cacheWrite: 1200, costUsd: 0.052 });
    const s = parseStdout(await fx("claude-stdout-structured.json"));
    expect(s.json).toEqual({ patients: [] });
    expect(s.stopReason).toBe("end_turn");
    expect(() => parseStdout(JSON.stringify({ is_error: true, result: "usage limit reached" }))).toThrow(/usage limit/);
    expect(() => parseStdout("garbage")).toThrow();
  });
});

describe("selectBackend", () => {
  test("auto uses claude-code when the probe passes", async () => {
    expect((await selectBackend({ env: {}, probeClaude: async () => true })).name).toBe("claude-code");
  });
  test("fails clearly without claude, and for api", async () => {
    await expect(selectBackend({ env: {}, probeClaude: async () => false })).rejects.toThrow(/claude/);
    await expect(selectBackend({ env: { LLM_BACKEND: "api" } })).rejects.toThrow(/not supported/);
  });
});

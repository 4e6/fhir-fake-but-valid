// "code" mode: the LLM writes one function that turns a planned patient into a Bundle; we run it for the whole cohort.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { config } from "./config.ts";
import { template } from "./generator.ts";
import { RefusalError } from "./llm/index.ts";
import type { Scenario, Sketch } from "./scenarios.ts";
import type { Bundle, LlmBackend, LlmRole, PaletteEntry, ValidationIssue } from "./types.ts";

const SYSTEM = "You write small, correct JavaScript modules that build FHIR resources. Output only code.";

/** Takes the module out of a code fence, if there is one. */
export function extractCode(text: string): string {
  const fence = text.match(/```(?:js|javascript|mjs)?\s*\n([\s\S]*?)\n?```/i);
  const code = (fence ? fence[1]! : text).trim();
  if (!/export\s+(function|const)\s+build\b/.test(code)) throw new Error("The model's answer has no exported build function");
  return code + "\n";
}

async function completeCode(backend: LlmBackend, role: LlmRole, user: string): Promise<string> {
  let ask = user;
  for (let attempt = 0; ; attempt++) {
    const res = await backend.complete({ role, system: SYSTEM, user: ask, maxTokens: config.maxTokens });
    if (res.stopReason === "refusal") throw new RefusalError(`The model refused (${role}): ${res.text.slice(0, 300)}`);
    try {
      if (res.stopReason === "max_tokens") throw new Error("The module was cut off at the token limit; write it more compactly");
      return extractCode(res.text);
    } catch (e) {
      if (attempt) throw e;
      ask = `${user}\n\nYour previous answer was unusable: ${(e as Error).message}.`;
    }
  }
}

export async function writeBuilder(backend: LlmBackend, scenario: Scenario): Promise<string> {
  const { $schema, ...schema } = z.toJSONSchema(scenario.sketchListSchema as z.ZodType) as any;
  const item = schema.properties.patients.items;
  return completeCode(backend, "generator", (await template("codegen-user.md"))
    .replace("{{extra}}", () => ("run" in item.properties ? "" : ", plus `mrn` (string), the patient's record number"))
    .replace("{{guide}}", () => scenario.systemPrompt)
    .replace("{{schema}}", () => JSON.stringify(item))
    .replace("{{palette}}", () => JSON.stringify(scenario.palette)));
}

export interface BuilderFailure { sketch: Sketch; issues: ValidationIssue[] }

/** The same mistake hits many patients, so errors are grouped across them by rule and place. */
export function groupErrors(failures: BuilderFailure[]): string[] {
  const groups = new Map<string, { patients: Set<string>; where: string; message: string }>();
  for (const f of failures) {
    for (const i of f.issues) {
      if (i.severity !== "error" && i.severity !== "fatal") continue;
      const where = i.expression.replace(/\[\d+\]/g, "[*]");
      const key = `${i.messageId}|${where}|${i.messageId === "LOCAL_builder" ? i.message : ""}`;
      const g = groups.get(key) ?? { patients: new Set<string>(), where, message: i.message.slice(0, 600) };
      g.patients.add(f.sketch.id);
      groups.set(key, g);
    }
  }
  return [...groups.values()].sort((a, b) => b.patients.size - a.patients.size).slice(0, 40)
    .map((g) => `- ${g.patients.size} patient(s), ${g.where}: ${g.message}`);
}

export async function repairBuilder(backend: LlmBackend, scenario: Scenario, code: string, failures: BuilderFailure[], total: number): Promise<string> {
  return completeCode(backend, "repairer", (await template("codegen-repair-user.md"))
    .replace("{{failing}}", () => String(failures.length))
    .replace("{{total}}", () => String(total))
    .replace("{{code}}", () => code)
    .replace("{{errors}}", () => groupErrors(failures).join("\n"))
    .replace("{{sketch}}", () => JSON.stringify(failures[0]!.sketch))
    .replace("{{palette}}", () => JSON.stringify(scenario.palette))
    .replace("{{guide}}", () => scenario.systemPrompt));
}

export type BuildResult = { bundle: Bundle } | { error: string };

// Runs inside the child process. The result goes to stdout, so the module's own console output is silenced.
const RUNNER = `
const { sketches, palette } = await Bun.stdin.json();
for (const k of ["log", "info", "warn", "error", "debug"]) console[k] = () => {};
const uuid = () => crypto.randomUUID();
const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619); return h >>> 0; };
const out = {};
let build, broken;
try { ({ build } = await import("./builder.mjs")); if (typeof build !== "function") throw new Error("no exported build function"); }
catch (e) { broken = "The module doesn't load: " + (e?.message ?? e); }
for (const s of sketches) {
  if (broken) { out[s.id] = { error: broken }; continue; }
  try {
    const pick = (list, salt) => list[hash(s.given + s.family + s.birthDate + salt) % list.length];
    const bundle = JSON.parse(JSON.stringify(build(structuredClone(s), { palette: structuredClone(palette), uuid, pick })));
    out[s.id] = Array.isArray(bundle?.entry) ? { bundle } : { error: "build didn't return a Bundle with an entry array" };
  } catch (e) { out[s.id] = { error: "build threw: " + (e?.message ?? e) }; }
}
await Bun.write(Bun.stdout, JSON.stringify(out));
`;

/**
 * Runs LLM-written code, so: own process, no environment, a time limit, and on macOS no network, no writes and no reads
 * from the home folder (except the Bun binary, in case it's installed there). Elsewhere there is no such sandbox.
 */
export async function runBuilder(code: string, palette: PaletteEntry[], sketches: Sketch[]): Promise<Record<string, BuildResult>> {
  const dir = mkdtempSync(join(tmpdir(), "fbv-builder-"));
  try {
    writeFileSync(join(dir, "builder.mjs"), code);
    writeFileSync(join(dir, "run.mjs"), RUNNER);
    const bun = process.execPath;
    const argv = [bun, "run", "--no-install", join(dir, "run.mjs")];
    if (process.platform === "darwin") {
      const q = (p: string) => JSON.stringify(resolve(p));
      argv.unshift("/usr/bin/sandbox-exec", "-p", [
        // No forking either: a grandchild would survive the time limit and keep stdout open.
        "(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)",
        `(deny file-read-data (subpath ${q(homedir())}))(allow file-read-data (subpath ${q(dirname(bun))}))`,
        `(deny process-exec)(allow process-exec (literal ${q(bun)}))`,
      ].join(""));
    }
    const proc = Bun.spawn(argv, {
      cwd: dir, env: {}, stdout: "pipe", stderr: "pipe",
      stdin: new Blob([JSON.stringify({ sketches, palette: Object.fromEntries(palette.map((p) => [p.key, p])) })]),
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, config.builderTimeoutMs);
    const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    let results: Record<string, BuildResult> = {};
    let error = timedOut ? `The module didn't finish within ${config.builderTimeoutMs / 1000}s` : `The module crashed (exit ${exit}): ${stderr.trim().slice(0, 500)}`;
    try { results = JSON.parse(stdout); } catch { /* reported per patient below */ }
    return Object.fromEntries(sketches.map((s) => [s.id, results[s.id] ?? { error }]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

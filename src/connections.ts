// Live status of everything outside this app that a run needs. Each check uses the service the way a run does,
// because an open port doesn't mean the IGs are loaded or the password works.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { countGenerated } from "./aidbox.ts";
import { config } from "./config.ts";
import { cleanEnv, ownCredential } from "./llm/claudeCode.ts";
import { listBuiltIn, loadScenario } from "./scenarios.ts";
import type { Json } from "./types.ts";

export type ConnectionState = "ok" | "warn" | "down";
export interface Connection {
  id: string;
  name: string;
  purpose: string;
  address: string;
  state: ConnectionState;
  /** One line: what was checked and found. */
  detail: string;
  /** What to do when it isn't ok. */
  fix?: string;
  ms: number;
}
type Finding = Pick<Connection, "state" | "detail" | "fix">;

const TIMEOUT_MS = 10_000;
const isTimeout = (e: unknown) => (e as Error)?.name === "TimeoutError";

/** The validator only warns about a profile it doesn't have, so ask it about every profile the scenarios use. */
export function missingProfiles(profiles: string[], outcome: Json): string[] {
  const unknown = (outcome?.issue ?? [])
    .filter((i: Json) => (i.extension ?? []).some((e: Json) => Object.values(e).some((v) => String(v).startsWith("VALIDATION_VAL_PROFILE_UNKNOWN"))))
    .map((i: Json) => String(i.details?.text ?? ""));
  return profiles.filter((p) => unknown.some((t: string) => t.includes(`'${p}'`)));
}

/** The test resources are empty, so a real validator always finds errors inside the Bundle. Other FHIR servers answer with an OperationOutcome too. */
export function looksValidated(outcome: Json): boolean {
  return outcome?.resourceType === "OperationOutcome" &&
    (outcome.issue ?? []).some((i: Json) => i.severity === "error" && String(i.expression?.[0] ?? "").startsWith("Bundle.entry["));
}

async function checkValidator(): Promise<Finding> {
  const fix = `Start it with: ${config.advice.validator} (ready in about 15 s; the first start downloads packages and takes minutes)`;
  const scenarios = await Promise.all((await listBuiltIn()).map((s) => loadScenario(s.name)));
  const wanted = scenarios.flatMap((s) => Object.entries(s.config.profiles));
  const bundle = {
    resourceType: "Bundle", type: "collection",
    entry: wanted.map(([resourceType, p]) => ({ fullUrl: `urn:uuid:${crypto.randomUUID()}`, resource: { resourceType, meta: { profile: [p] } } })),
  };
  try {
    const res = await fetch(`${config.validatorUrl}/validateResource`, {
      method: "POST", body: JSON.stringify(bundle), signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "Content-Type": "application/fhir+json", Accept: "application/fhir+json" },
    });
    const outcome = (await res.json()) as Json;
    if (!res.ok || !looksValidated(outcome)) return { state: "down", detail: "Something else is answering on this address", fix };
    const missing = missingProfiles(wanted.map(([, p]) => p), outcome);
    const lacking = scenarios.filter((s) => Object.values(s.config.profiles).some((p) => missing.includes(p))).map((s) => s.config.title);
    if (lacking.length) return { state: "down", detail: `Running, but without the IG for: ${lacking.join(", ")}`, fix: `Stop it and start it again with: ${config.advice.validatorRestart}` };
    return { state: "ok", detail: `Profiles loaded for both built-in IGs; yours are loaded when a run starts` };
  } catch (e) {
    if (isTimeout(e)) return { state: "warn", detail: `No answer within ${TIMEOUT_MS / 1000} s; it may be busy with a run`, fix: `If no run is active, restart it: ${config.advice.validatorRestart}` };
    return { state: "down", detail: "Not running", fix };
  }
}

async function checkAidboxConnection(): Promise<Finding> {
  try {
    const n = await countGenerated(TIMEOUT_MS);
    return { state: "ok", detail: `Signed in; holds ${n} generated patient${n === 1 ? "" : "s"}` };
  } catch (e) {
    const detail = (e as Error).message;
    if (detail.includes("is unreachable")) return { state: "down", detail: "Not running, or not answering", fix: "Start it with: cd aidbox && docker compose up -d" };
    return { state: "down", detail, fix: `Check BOX_ROOT_CLIENT_SECRET in aidbox/docker-compose.yaml, and the license at ${config.aidboxPublicUrl}` };
  }
}

async function checkTerminology(): Promise<Finding> {
  const fix = "Check this computer's internet connection. Without it, the validator can't check codes it hasn't seen before.";
  try {
    const res = await fetch(`${config.txUrl}/CodeSystem/$lookup?system=http://loinc.org&code=4548-4`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { state: "down", detail: `Looking up a LOINC code failed (HTTP ${res.status})`, fix };
    return { state: "ok", detail: "Looked up a LOINC code" };
  } catch (e) {
    return { state: "down", detail: isTimeout(e) ? `No answer within ${TIMEOUT_MS / 1000} s` : "Not reachable", fix };
  }
}

/** The outcome of the newest Claude call in any run: usage limits only show up there. */
export function lastClaudeCall(runsDir: string): { at: number; error?: string } | undefined {
  if (!existsSync(runsDir)) return undefined;
  let newest: { file: string; at: number } | undefined;
  for (const d of readdirSync(runsDir)) {
    const file = join(runsDir, d, "usage.jsonl");
    const at = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && at > (newest?.at ?? 0)) newest = { file, at };
  }
  if (!newest) return undefined;
  for (const line of readFileSync(newest.file, "utf8").trim().split("\n").reverse()) {
    try {
      const { error } = JSON.parse(line);
      if (error === "run aborted") continue; // never reached Claude
      return { at: newest.at, ...(error ? { error: String(error).replace(/^claude exited with code \d+:\s*/, "").slice(0, 200) } : {}) };
    } catch { /* torn line */ }
  }
  return undefined;
}

const USAGE_WINDOW_MS = 5 * 3600_000;
const FROM_ENV = {
  token: { name: "a token", renew: "make a new token with: claude setup-token" },
  api_key: { name: "an API key", renew: "check the key at platform.claude.com" },
};
const STARTED = Date.now() - performance.now();

export function claudeFinding(status: Json, last: { at: number; error?: string } | undefined, own?: keyof typeof FROM_ENV, now = Date.now(), started = STARTED): Finding {
  if (!status?.loggedIn) return { state: "down", detail: "Not logged in", fix: config.advice.claudeLogin };
  const cred = own && FROM_ENV[own]; // not from `status`: a key stored by Claude Code's own login looks the same there
  // It can only change with a restart, so older calls say nothing about this one.
  if (cred && last && last.at < started) last = undefined;
  const using = cred ? `Uses ${cred.name}` : "Logged in";
  if (last?.error && now - last.at < USAGE_WINDOW_MS) {
    const min = Math.max(0, Math.round((now - last.at) / 60_000));
    return { state: "warn", detail: `${using}, but the last call, ${min} min ago, failed: ${last.error}`, fix: `If it's a usage limit, wait until it resets.${cred ? ` If it couldn't sign in, ${cred.renew}.` : ""} This clears after the next successful call.` };
  }
  // "Logged in" then only means that there is one; a made-up one counts too.
  if (cred && (!last || last.error)) return { state: "warn", detail: `${using}, but ${last ? "the last call with it failed" : "no call has used it since the app started"}`, fix: `Start a run that calls Claude. If it can't sign in, ${cred.renew}` };
  return { state: "ok", detail: `${using}${last && !last.error ? "; the last call worked" : ""}` };
}

async function checkClaude(runsDir: string): Promise<Finding> {
  let proc;
  try { proc = Bun.spawn(["claude", "auth", "status"], { env: cleanEnv(process.env), stdout: "pipe", stderr: "ignore", timeout: TIMEOUT_MS }); }
  catch { return { state: "down", detail: "Claude Code isn't installed", fix: "Install Claude Code, then run: claude auth login" }; }
  const text = await new Response(proc.stdout).text();
  let status: Json;
  // The answer also holds the account's email; only the login state and plan are used, because this page gets projected.
  try { status = JSON.parse(text); } catch { return { state: "warn", detail: "Couldn't read the login status", fix: "Run: claude auth status" }; }
  return claudeFinding(status, lastClaudeCall(runsDir), ownCredential(process.env));
}

export async function checkConnections(runsDir = config.runsDir): Promise<Connection[]> {
  const run = async (info: Pick<Connection, "id" | "name" | "purpose" | "address">, check: () => Promise<Finding>): Promise<Connection> => {
    const t = Date.now();
    const finding = await check().catch((e): Finding => ({ state: "down", detail: `The check failed: ${(e as Error).message}` }));
    return { ...info, ...finding, ms: Date.now() - t };
  };
  return Promise.all([
    run({ id: "claude", name: "Claude", purpose: "Plans the patients, writes the FHIR and fixes errors", address: `Claude Code ${config.inContainer ? "in the app's container" : "on this computer"}` }, () => checkClaude(runsDir)),
    run({ id: "validator", name: "HL7 validator", purpose: "Checks every patient against the IG's profiles", address: config.validatorUrl }, checkValidator),
    run({ id: "terminology", name: "Terminology server", purpose: "Tells the validator which codes and names are real", address: config.txUrl }, checkTerminology),
    run({ id: "aidbox", name: "Aidbox", purpose: "Stores the finished patients", address: config.aidboxPublicUrl }, checkAidboxConnection),
  ]);
}

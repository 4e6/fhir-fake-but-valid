import { homedir } from "node:os";
import { join } from "node:path";
import type { LlmRole } from "./types.ts";

export const ROOT = join(import.meta.dir, "..");

const env = process.env;
/** Set in the container image (see compose.yaml); changes only the advice given when something is down. */
const inContainer = env.FBV_CONTAINER === "1";

export const config = {
  models: {
    planner: "claude-sonnet-5-5",
    generator: "claude-sonnet-5-5",
    repairer: "claude-sonnet-5-5",
  } as Record<LlmRole, string>,
  effort: { planner: "medium", generator: "medium", repairer: "low" } as Record<LlmRole, string>,
  maxTokens: 32000,
  concurrency: { api: 5, "claude-code": 3 },
  maxRepairs: 3,
  planChunk: 10,
  /** "code" mode has no per-patient LLM calls, so its few planner calls run side by side. */
  codeModeConcurrency: 6,
  serviceConcurrency: 6,
  builderTimeoutMs: 60_000,
  llmTimeoutMs: 10 * 60_000,
  serviceTimeoutMs: 120_000,
  validatorUrl: env.VALIDATOR_URL ?? "http://localhost:8099",
  txUrl: env.TX_URL ?? "https://tx.health-samurai.io/fhir",
  aidboxUrl: env.AIDBOX_URL ?? "http://localhost:8080",
  /** Where the user's browser finds Aidbox, when that differs from where this process does. */
  aidboxPublicUrl: env.AIDBOX_PUBLIC_URL || env.AIDBOX_URL || "http://localhost:8080",
  port: Number(env.PORT ?? 3000),
  /** Only a container needs another address: its port is then published on the host's 127.0.0.1. */
  bindHost: env.BIND_HOST || "127.0.0.1",
  /** Unix socket of the container that runs LLM-written code (src/sandboxServer.ts). */
  sandboxSocket: env.SANDBOX_SOCKET || undefined,
  inContainer,
  advice: inContainer ? {
    validator: "docker compose up -d validator",
    validatorRestart: "docker compose restart validator",
    claudeLogin: "Put a token from claude setup-token (CLAUDE_CODE_OAUTH_TOKEN) or an API key (FBV_ANTHROPIC_API_KEY) in docker.env, then: docker compose up -d",
  } : {
    validator: "bun run validator",
    validatorRestart: "bun run validator",
    claudeLogin: "Run: claude auth login. Or put a token or an API key in .env (see .env.example) and restart the app",
  },
  sourceTag: "urn:fake-but-valid",
  runsDir: env.RUNS_DIR || join(ROOT, "runs"),
  /** IGs the user loaded or created; git-ignored. */
  igsDir: env.IGS_DIR || join(ROOT, "igs"),
  /** The functions Claude wrote once per scenario ("instant" mode); git-ignored. */
  generatorsDir: env.GENERATORS_DIR || join(ROOT, "generators"),
  registryUrl: "https://packages.fhir.org",
  fhirCacheDir: join(homedir(), ".fhir", "packages"),
};

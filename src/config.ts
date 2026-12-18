import { homedir } from "node:os";
import { join } from "node:path";
import type { LlmRole } from "./types.ts";

export const ROOT = join(import.meta.dir, "..");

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
  validatorUrl: process.env.VALIDATOR_URL ?? "http://localhost:8099",
  txUrl: process.env.TX_URL ?? "https://tx.health-samurai.io/fhir",
  aidboxUrl: process.env.AIDBOX_URL ?? "http://localhost:8080",
  port: Number(process.env.PORT ?? 3000),
  sourceTag: "urn:fake-but-valid",
  runsDir: join(ROOT, "runs"),
  /** IGs the user loaded or created; git-ignored. */
  igsDir: join(ROOT, "igs"),
  /** The functions Claude wrote once per scenario ("instant" mode); git-ignored. */
  generatorsDir: join(ROOT, "generators"),
  registryUrl: "https://packages.fhir.org",
  fhirCacheDir: join(homedir(), ".fhir", "packages"),
};

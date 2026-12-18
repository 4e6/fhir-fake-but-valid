import { join } from "node:path";
import type { LlmRole } from "./types.ts";

export const ROOT = join(import.meta.dir, "..");

export const config = {
  models: {
    planner: "claude-opus-5-5",
    generator: "claude-opus-5-5",
    repairer: "claude-opus-5-5",
  } as Record<LlmRole, string>,
  effort: { planner: "medium", generator: "medium", repairer: "low" } as Record<LlmRole, string>,
  maxTokens: 32000,
  concurrency: { api: 5, "claude-code": 3 },
  maxRepairs: 3,
  planChunk: 10,
  llmTimeoutMs: 10 * 60_000,
  serviceTimeoutMs: 120_000,
  validatorUrl: process.env.VALIDATOR_URL ?? "http://localhost:8099",
  txUrl: process.env.TX_URL ?? "https://tx.health-samurai.io/fhir",
  aidboxUrl: process.env.AIDBOX_URL ?? "http://localhost:8080",
  port: Number(process.env.PORT ?? 3000),
  sourceTag: "urn:fake-but-valid",
  runsDir: join(ROOT, "runs"),
};

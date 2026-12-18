// Shared contracts. Every module codes against these.

export type Json = any;

export interface BundleEntry {
  fullUrl?: string;
  resource: Json;
  request?: { method: string; url: string };
}
export interface Bundle {
  resourceType: "Bundle";
  type: string;
  entry: BundleEntry[];
}

export interface ValidationIssue {
  severity: "fatal" | "error" | "warning" | "information";
  message: string;
  /** FHIRPath with the jar's block comments stripped. */
  expression: string;
  messageId: string;
  entryIndex?: number;
}

/** How the first draft is written. "guided": IG guide + verified codes in the prompt. "memory": only the profile URLs, so
 *  the draft shows what the LLM knows by itself; repairs always get the guide. "code": the LLM writes one function that
 *  builds every patient's Bundle, and repairs fix that function. "instant": like "code", but Claude also writes the function
 *  that invents the patients, once per scenario; later runs reuse both and call no LLM. "agent": the user's own agent supplies both
 *  functions over MCP; no LLM call, no repairs, and it isn't offered by POST /api/runs or the CLI. */
export type GeneratorMode = "guided" | "memory" | "code" | "instant" | "agent";
export const GENERATOR_MODES: GeneratorMode[] = ["guided", "memory", "code", "instant"];
/** Modes where one function builds the whole cohort, so the cohort is handled together instead of patient by patient. */
export const isCohortMode = (mode: GeneratorMode) => mode === "code" || mode === "instant" || mode === "agent";
/** Patients per run. Cohort modes don't pay for each patient, so they can go further. */
export const maxPatients = (mode: GeneratorMode) => (isCohortMode(mode) ? 500 : 200);

/** "raw" = the generator's untouched output; 0 = after normalizing; 1..maxRepairs = after each repair. */
export type Stage = "raw" | number;

export interface IssueCounts { errors: number; distinctErrors: number; warnings: number }
export interface RoundResult extends IssueCounts { stage: Stage; issues: ValidationIssue[] }

export interface PaletteEntry {
  key: string;
  kind: "condition" | "lab" | "code";
  system: string;
  code: string;
  display: string;
  unit?: { system: string; code: string };
  referenceRange?: { low?: number; high?: number };
}

export interface ScenarioConfig {
  name: string;
  title: string;
  /** Path relative to the repo root. */
  systemPrompt: string;
  sketchSchema: string;
  profiles: Record<string, string>;
  bannedExtensionSuffixes: string[];
  identifierSystem: string;
  /** Paths relative to the repo root, in the order to PUT them. */
  aidboxPreload: string[];
  /** IGs added by the user: types with several chosen profiles, where the LLM picks one per resource. */
  multiProfiles?: Record<string, string[]>;
  /** IGs added by the user: what the validator loads before a run, a package id or a path relative to the repo root. */
  igSource?: string;
}

/** IGs added by the user: how to plan patients for it. Written by the LLM, checked by code. */
export interface Recipe {
  records: RecipeRecord[];
}
export interface RecipeRecord {
  /** Name of the list in the sketch; "patient" is the single Patient. */
  key: string;
  type: string;
  /** Absent for a plain Patient, when the IG has no chosen Patient profile. */
  profile?: string;
  perPatient: string;
  fields: { name: string; type: "string" | "date" | "number" | "boolean" | "code"; description: string; codes: string[] }[];
}

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd?: number }

export type LlmRole = "planner" | "generator" | "repairer";
export interface LlmRequest {
  role: LlmRole;
  system: string;
  user: string;
  /** Planner only. */
  jsonSchema?: object;
  maxTokens: number;
}
export interface LlmResponse { text: string; json?: unknown; stopReason: string; usage: Usage }
export interface LlmBackend {
  name: "api" | "claude-code" | "agent";
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export interface LoadedRef { resourceType: string; id: string }

export type RunEventBody =
  | { type: "run_started"; scenario: string; title: string; mode: GeneratorMode; n: number; backend: string; models: Record<LlmRole, string>;
      /** Agent mode: which saved generator, and whether valid patients are written to Aidbox. */
      generator?: { name: string; version: number }; load?: boolean }
  /** Sent once per planner chunk; patients accumulate. */
  | { type: "plan_ready"; patients: { id: string; name: string }[] }
  /** Cohort modes: what is happening to the shared builder function. round 0 = first version. In instant mode "writing" covers both functions. */
  | { type: "builder"; round: number; status: "writing" | "ready" | "repairing" | "failed"; reason?: string; reused?: true }
  /** Instant mode, once the cohort is drawn: each proportion the description states, what was asked and what the cohort got. */
  | { type: "facts"; facts: { label: string; target: number; actual: number | null }[]; reused: boolean }
  | { type: "raw"; patientId: string; errors: number; distinctErrors: number; warnings: number }
  | { type: "normalized"; patientId: string; round: number; fixes: string[] }
  | { type: "round"; patientId: string; round: number; errors: number; distinctErrors: number; warnings: number }
  | { type: "patient_done"; patientId: string; status: "loaded" | "failed" | "valid"; rounds: number; stage?: string; reason?: string; link?: string }
  /** Something the user should know that doesn't stop the run. */
  | { type: "note"; text: string }
  | { type: "run_failed"; reason: string }
  | { type: "run_done"; loaded: number; failed: number; /** Agent mode without loading: patients with no errors. */ valid?: number; seconds: number; usage: Usage };
export type RunEvent = RunEventBody & { runId: string; ts: string };

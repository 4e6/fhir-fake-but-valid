import { config } from "./config.ts";
import { checkReferences } from "./refcheck.ts";
import type { Bundle, IssueCounts, Json, ValidationIssue } from "./types.ts";

export class ValidatorUnavailableError extends Error {}

const SEVERITIES = ["fatal", "error", "warning", "information"];
/** "Unable to find a profile match" on every resource that references an invalid one. */
export const CASCADE_IDS = new Set(["Reference_REF_CantMatchChoice"]);

export function parseOutcome(oo: Json): ValidationIssue[] {
  return (oo?.issue ?? []).map((i: Json): ValidationIssue => {
    const ext = (i.extension ?? []).find((e: Json) => String(e.url).endsWith("operationoutcome-message-id"));
    const valueKey = ext && Object.keys(ext).find((k) => k.startsWith("value"));
    const expression = String(i.expression?.[0] ?? "").replace(/\/\*[^*]*\*\//g, "");
    const entry = /^Bundle\.entry\[(\d+)\]/.exec(expression);
    const messageId = String((valueKey && ext[valueKey]) || i.code || "unknown");
    // The jar only warns when a profile's IG isn't loaded; without the profile nothing was checked, so that's an error here.
    const unknownProfile = messageId.startsWith("VALIDATION_VAL_PROFILE_UNKNOWN");
    return {
      severity: unknownProfile || !SEVERITIES.includes(i.severity) ? "error" : i.severity,
      message: i.details?.text ?? i.diagnostics ?? "",
      expression,
      messageId,
      ...(entry ? { entryIndex: Number(entry[1]) } : {}),
    };
  });
}

async function post(path: string, body: Json, contentType = "application/fhir+json"): Promise<Json> {
  try {
    const res = await fetch(`${config.validatorUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": contentType, Accept: "application/fhir+json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.serviceTimeoutMs),
    });
    return await res.json();
  } catch (e) {
    throw new ValidatorUnavailableError(
      `Validator at ${config.validatorUrl} is unreachable or not answering (${(e as Error).message}). Start it with: ${config.advice.validator}`,
    );
  }
}

/** One resource, without the Bundle checks. */
export async function validateResource(resource: Json): Promise<ValidationIssue[]> {
  const oo = await post("/validateResource", resource);
  if (oo?.resourceType !== "OperationOutcome") {
    throw new ValidatorUnavailableError(`Validator at ${config.validatorUrl} did not return an OperationOutcome`);
  }
  return parseOutcome(oo);
}

export async function validateBundle(bundle: Bundle): Promise<ValidationIssue[]> {
  return [...(await validateResource(bundle)), ...checkReferences(bundle)];
}

/** Adds an IG to the running validator. The source must come from this app, never from a request: the jar reads any path it gets. */
export async function loadIg(source: string): Promise<void> {
  const oo = await post("/loadIG", { ig: source }, "application/json");
  const bad = (oo?.issue ?? []).find((i: Json) => i.severity === "error" || i.severity === "fatal");
  if (bad || oo?.resourceType !== "OperationOutcome") throw new Error(`The validator couldn't load the IG: ${bad?.details?.text ?? "unexpected answer"}`);
}

/** Fills in the snapshot of a profile that only has a differential. Its IG must be loaded. */
export async function snapshot(profile: Json): Promise<Json> {
  const out = await post("/snapshot", profile);
  if (!out?.snapshot?.element) throw new Error(`The validator couldn't expand ${profile.url}: ${out?.issue?.[0]?.details?.text ?? "no snapshot"}`);
  return out;
}

export function isError(i: ValidationIssue): boolean {
  return i.severity === "error" || i.severity === "fatal";
}

export function countIssues(issues: ValidationIssue[]): IssueCounts {
  const errors = issues.filter(isError);
  const distinct = (list: ValidationIssue[]) => new Set(list.map((i) => `${i.entryIndex ?? ""}|${i.messageId}`)).size;
  const root = errors.filter((i) => !CASCADE_IDS.has(i.messageId));
  return {
    errors: errors.length,
    distinctErrors: distinct(root.length ? root : errors),
    warnings: issues.filter((i) => i.severity === "warning").length,
  };
}

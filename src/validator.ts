import { config } from "./config.ts";
import { checkReferences } from "./refcheck.ts";
import type { Bundle, IssueCounts, Json, ValidationIssue } from "./types.ts";

export class ValidatorUnavailableError extends Error {}

const SEVERITIES = ["fatal", "error", "warning", "information"];
/** "Unable to find a profile match" on every resource that references an invalid one. */
const CASCADE_IDS = new Set(["Reference_REF_CantMatchChoice"]);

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

export async function validateBundle(bundle: Bundle): Promise<ValidationIssue[]> {
  let oo: Json;
  try {
    const res = await fetch(`${config.validatorUrl}/validateResource`, {
      method: "POST",
      headers: { "Content-Type": "application/fhir+json", Accept: "application/fhir+json" },
      body: JSON.stringify(bundle),
      signal: AbortSignal.timeout(config.serviceTimeoutMs),
    });
    oo = await res.json();
  } catch (e) {
    throw new ValidatorUnavailableError(
      `Validator at ${config.validatorUrl} is unreachable or not answering (${(e as Error).message}). Start it with: bun run validator`,
    );
  }
  if (oo?.resourceType !== "OperationOutcome") {
    throw new ValidatorUnavailableError(`Validator at ${config.validatorUrl} did not return an OperationOutcome`);
  }
  return [...parseOutcome(oo), ...checkReferences(bundle)];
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

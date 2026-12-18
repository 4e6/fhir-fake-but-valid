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
    return {
      severity: SEVERITIES.includes(i.severity) ? i.severity : "error",
      message: i.details?.text ?? i.diagnostics ?? "",
      expression,
      messageId: String((valueKey && ext[valueKey]) || i.code || "unknown"),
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
    });
    oo = await res.json();
  } catch (e) {
    throw new ValidatorUnavailableError(
      `Validator at ${config.validatorUrl} is unreachable (${(e as Error).message}). Start it with: bun run validator`,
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

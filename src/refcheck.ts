import type { Bundle, Json, ValidationIssue } from "./types.ts";

/** Every string property named `reference` must equal some entry's fullUrl (the jar doesn't check urn:uuid targets). */
export function checkReferences(bundle: Bundle): ValidationIssue[] {
  const entries = Array.isArray(bundle?.entry) ? bundle.entry : [];
  const urls = new Set(entries.map((e) => e?.fullUrl).filter((u): u is string => typeof u === "string"));
  const issues: ValidationIssue[] = [];

  const walk = (node: Json, path: string, entryIndex: number) => {
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`, entryIndex));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        const p = `${path}.${k}`;
        if (k === "reference" && typeof v === "string") {
          if (v.startsWith("#") || urls.has(v)) continue; // contained refs are the jar's job
          issues.push({
            severity: "error",
            messageId: "LOCAL_unresolved_reference",
            message: `Reference ${v} does not match any entry fullUrl`,
            expression: p,
            entryIndex,
          });
        } else walk(v, p, entryIndex);
      }
    }
  };

  entries.forEach((e, i) => walk(e?.resource, `Bundle.entry[${i}].resource`, i));
  return issues;
}

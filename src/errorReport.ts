// What was wrong in a run's drafts, grouped by kind of mistake, with what it was, what it became and who fixed it.
// Read from the run folder, so it works for past runs too.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import type { Json, ValidationIssue } from "./types.ts";
import { CASCADE_IDS, isError } from "./validator.ts";

/** One mistake in one resource of one patient. `stage` indexes: 0 first draft, 1 after automatic fixes, 2 after Claude's fix 1, ... */
export interface ErrorItem { patient: string; where: string; message: string; was?: string; now?: string; firstSeen: number; fixedAt: number | null }
export interface ErrorGroup { title: string; why: string; resource: string; items: ErrorItem[] }

const NOT_ON_LIST = "Code not on the IG's list";
const KINDS: [RegExp, string, string][] = [
  [/^LOCAL_builder/, "The generator crashed", "The function that builds the patient stopped with an error."],
  [/^LOCAL_incomplete/, "A planned record is missing", "The patient's plan has it, but the FHIR data doesn't."],
  [/^LOCAL_unresolved/, "A link leads nowhere", "It points to a record that isn't in the data."],
  [/Display_Name|Invalid display|Wrong Display/i, "Right code, wrong official name", "The code exists, but the terminology server has another name for it."],
  [/URL_EXAMPLE/, "Placeholder web address", "Addresses like example.org aren't allowed in real data."],
  [/Unknown_Code|Unknown code/i, "The code doesn't exist", "The terminology server doesn't know it."],
  [/TX_NoValid|TX_Confirm|not in the value set|value set/i, NOT_ON_LIST, "The IG only allows certain codes here."],
  [/MAGIC/, "Wrong code for this measurement", "FHIR fixes one code for this kind of measurement."],
  [/Extension_EXT_Unknown/i, "Extension that doesn't exist", "Neither FHIR nor the IG defines it."],
  [/Profile_Minimum/i, "Something required is missing", "The IG says this must be present."],
  [/Profile_Maximum/i, "Too many of something", "The IG allows fewer here."],
  [/^Reference_/, "Link to a record that doesn't fit", "The linked record breaks its own rules, or is of the wrong type."],
];
function kindOf(i: ValidationIssue): { title: string; why: string } {
  for (const text of [i.messageId, i.message]) for (const [re, title, why] of KINDS) if (re.test(text ?? "")) return { title, why };
  return { title: "Another rule broken", why: "See the validator's message." };
}

/** The value an issue points at, as short text; undefined when it isn't a simple value. */
function valueAt(bundle: Json, expression: string, withSystem = false): string | undefined {
  let v: Json = bundle;
  const path = expression.replace(/^Bundle\.?/, "").replace(/\.value\.ofType\((\w)(\w*)\)/g, (_, a, b) => `.value${a.toUpperCase()}${b}`);
  for (const part of path.split(".").filter(Boolean)) {
    const m = /^(\w+)(?:\[(\d+)\])?$/.exec(part);
    if (!m || v === null || typeof v !== "object") return undefined;
    v = v[m[1]!];
    if (m[2] !== undefined) v = Array.isArray(v) ? v[Number(m[2])] : undefined;
  }
  if (v && typeof v === "object") {
    const codes = (Array.isArray(v.coding) ? v.coding : [v]).filter((c: Json) => typeof c?.code === "string");
    return codes.map((c: Json) => `${c.code}${c.display ? ` (${c.display})` : ""}${withSystem && c.system ? ` from ${c.system}` : ""}`).join(", ").slice(0, 300) || undefined;
  }
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v).slice(0, 200) : undefined;
}

/** For "must be present" errors the issue points at the parent, and only the message names what is missing. */
const missing = (message: string) => (/^Slice '([^']+)'/.exec(message) ?? /^([\w.:[\]]+): minimum required/.exec(message))?.[1]?.replace(/^[A-Z]\w*\./, "");

const read = (f: string): Json => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return undefined; } };
/** The same counting as on the page (countIssues): one per kind and resource, without errors that only follow from others. */
const rootErrors = (issues: Json): ValidationIssue[] => {
  const errors = (Array.isArray(issues) ? issues : []).filter(isError), root = errors.filter((i) => !CASCADE_IDS.has(i.messageId));
  return [...new Map((root.length ? root : errors).map((i) => [`${i.entryIndex ?? ""}|${i.messageId}`, i])).values()];
};

export function errorReport(dir: string): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  const files = ["raw", ...Array.from({ length: config.maxRepairs + 1 }, (_, k) => `round${k}`)];
  for (const pid of readdirSync(dir).filter((d) => /^p\d+$/.test(d)).sort()) {
    // A missing stage wasn't reached, or its repair call failed; `at` keeps the fix numbers right.
    const stages = files.map((f, at) => ({ at, f: join(dir, pid, f) })).filter(({ f }) => existsSync(`${f}.issues.json`))
      .map(({ at, f }) => ({ at, bundle: undefined as Json, file: `${f}.bundle.json`, errors: rootErrors(read(`${f}.issues.json`)) }));
    if (!stages.some((s) => s.errors.length)) continue;
    for (const s of stages) s.bundle = read(s.file);
    const typeOf = (s: (typeof stages)[number], i: ValidationIssue): string => (i.entryIndex === undefined ? "" : s.bundle?.entry?.[i.entryIndex]?.resource?.resourceType ?? "");
    const key = (s: (typeof stages)[number], i: ValidationIssue) => `${i.messageId}|${typeOf(s, i)}|${i.entryIndex ?? ""}`;
    const seen = new Set<string>();
    stages.forEach((s) => {
      for (const i of s.errors) {
        const k = key(s, i);
        if (seen.has(k)) continue; // still the same mistake, seen at an earlier stage
        seen.add(k);
        // Fixed means gone for good: not back later, and not merely hidden because the generator crashed. 0: still there.
        const gone = (stages.findLastIndex((x) => x.errors.some((e) => key(x, e) === k || e.messageId === "LOCAL_builder")) + 1) % stages.length;
        const { title, why } = kindOf(i), resource = typeOf(s, i);
        const withSystem = title === NOT_ON_LIST; // there the code can be right and its system wrong
        const g = groups.get(`${title}|${resource}`) ?? { title, why, resource, items: [] };
        const after = gone > 0 && stages[gone]!.bundle?.entry?.[i.entryIndex ?? 0]?.resource?.resourceType === resource ? valueAt(stages[gone]!.bundle, i.expression, withSystem) : undefined;
        const absent = missing(i.message), was = absent ? "missing" : valueAt(s.bundle, i.expression, withSystem);
        g.items.push({
          patient: pid, where: absent ?? i.expression.replace(/^Bundle\.entry\[\d+\]\.resource\.?/, "").replace(/\[\d+\]/g, "").replace(/\.value\.ofType\(\w+\)/g, ".value"), message: i.message.slice(0, 1000),
          ...(was !== undefined ? { was } : {}), ...(after !== undefined && after !== was && !absent ? { now: after } : {}), firstSeen: s.at, fixedAt: gone > 0 ? stages[gone]!.at : null,
        });
        groups.set(`${title}|${resource}`, g);
      }
    });
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length);
}

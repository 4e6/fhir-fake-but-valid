// The result files of an agent run, for the agent to analyze with its own tools: one bundle per patient without errors,
// and every resource of those patients as one line of NDJSON, with ids and references that can be joined on.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Json } from "./types.ts";

const readJson = (f: string): Json => JSON.parse(readFileSync(f, "utf8"));
const hasError = (issues: Json[]) => issues.some((i) => i.severity === "error" || i.severity === "fatal");

/** Replaces every reference that points at an entry's fullUrl with `Type/id`. */
function rewrite(v: Json, to: Map<string, string>): Json {
  if (Array.isArray(v)) return v.map((x) => rewrite(x, to));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "reference" && typeof x === "string" ? (to.get(x) ?? x) : rewrite(x, to)]));
  }
  return v;
}

/** Writes runs/<id>/export/. The ids are the uuids of the fullUrls, not Aidbox's (those are in loaded.json). Returns the counts. */
export function exportRun(runDir: string): { patients: number; resources: number } {
  const plan: { id: string }[] = existsSync(join(runDir, "plan.json")) ? readJson(join(runDir, "plan.json")) : [];
  const out = join(runDir, "export");
  mkdirSync(join(out, "patients"), { recursive: true });
  const lines: string[] = [];
  let patients = 0;
  for (const { id: pid } of plan) {
    const bf = join(runDir, pid, "round0.bundle.json"), inf = join(runDir, pid, "round0.issues.json");
    if (!existsSync(bf) || !existsSync(inf) || hasError(readJson(inf))) continue;
    const bundle = readJson(bf);
    writeFileSync(join(out, "patients", `${pid}.json`), JSON.stringify(bundle, null, 2));
    patients++;
    const entries: Json[] = Array.isArray(bundle.entry) ? bundle.entry : [];
    const to = new Map<string, string>();
    for (const e of entries) {
      const r = e.resource;
      if (!r?.resourceType) continue;
      const id = typeof e.fullUrl === "string" && e.fullUrl.startsWith("urn:uuid:") ? e.fullUrl.slice(9) : r.id ?? crypto.randomUUID();
      e._id = id;
      if (e.fullUrl) to.set(e.fullUrl, `${r.resourceType}/${id}`);
    }
    for (const e of entries) {
      if (!e.resource?.resourceType) continue;
      lines.push(JSON.stringify({ ...rewrite(e.resource, to), id: e._id }));
    }
  }
  writeFileSync(join(out, "resources.ndjson"), lines.length ? lines.join("\n") + "\n" : "");
  return { patients, resources: lines.length };
}

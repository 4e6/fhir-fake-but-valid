import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { config, ROOT } from "./config.ts";
import type { Json, PaletteEntry } from "./types.ts";

const paletteFile = (scenario: string) => join(ROOT, "scenarios", scenario, "palette.json");

export async function loadPalette(scenario: string): Promise<PaletteEntry[]> {
  return Bun.file(paletteFile(scenario)).json();
}

/** Official display from the terminology server; null when the code is unknown (404). */
export async function lookupDisplay(system: string, code: string): Promise<string | null> {
  const url = `${config.txUrl}/CodeSystem/$lookup?system=${encodeURIComponent(system)}&code=${encodeURIComponent(code)}`;
  const res = await fetch(url, { headers: { Accept: "application/fhir+json" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`tx $lookup ${system}|${code} failed: HTTP ${res.status}`);
  const params: Json = await res.json();
  return params.parameter?.find((p: Json) => p.name === "display")?.valueString ?? null;
}

/** CodeSystems shipped with the scenario's IG, keyed by canonical url. */
async function localCodeSystems(scenario: string): Promise<Map<string, Map<string, string>>> {
  const dir = join(ROOT, "scenarios", scenario, "ig");
  const out = new Map<string, Map<string, string>>();
  let files: string[] = [];
  try { files = await readdir(dir); } catch { return out; }
  for (const f of files.filter((f) => f.endsWith(".json"))) {
    const r: Json = await Bun.file(join(dir, f)).json();
    if (r.resourceType !== "CodeSystem" || !r.url) continue;
    out.set(r.url, new Map((r.concept ?? []).map((c: Json) => [c.code, c.display])));
  }
  return out;
}

export type PaletteCheck = { key: string; code: string; status: "ok" | "updated" | "unknown" | "local"; display: string };

/** Checks every entry against the tx server (or the IG's own CodeSystems) and rewrites palette.json with the official displays. */
export async function verifyPalette(scenario: string): Promise<PaletteCheck[]> {
  const palette = await loadPalette(scenario);
  const local = await localCodeSystems(scenario);
  const results: PaletteCheck[] = [];
  let changed = false;
  for (const e of palette) {
    const cs = local.get(e.system);
    if (cs) {
      const official = cs.get(e.code);
      if (official === undefined) { results.push({ key: e.key, code: e.code, status: "unknown", display: e.display }); continue; }
      if (official !== e.display) { e.display = official; changed = true; }
      results.push({ key: e.key, code: e.code, status: "local", display: e.display });
      continue;
    }
    const official = await lookupDisplay(e.system, e.code);
    if (official === null) { results.push({ key: e.key, code: e.code, status: "unknown", display: e.display }); continue; }
    const updated = official !== e.display;
    if (updated) { e.display = official; changed = true; }
    results.push({ key: e.key, code: e.code, status: updated ? "updated" : "ok", display: e.display });
  }
  if (changed) await Bun.write(paletteFile(scenario), JSON.stringify(palette, null, 2) + "\n");
  return results;
}

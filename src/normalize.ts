import { randomUUID } from "node:crypto";
import { config } from "./config.ts";
import type { Bundle, BundleEntry, Json, ScenarioConfig } from "./types.ts";

const UUID_URL = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXAMPLE_SYSTEM = /example\.(org|com)/i;

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** Deterministic fixes after every LLM output (plan §6.5). Pure; a second pass over its own output yields no fixes. */
export function normalize(input: Bundle, scenario: ScenarioConfig): { bundle: Bundle; fixes: string[] } {
  const bundle: Bundle = structuredClone(input) ?? ({} as Bundle);
  const fixes: string[] = [];
  const counts = new Map<string, number>();
  const bump = (what: string) => counts.set(what, (counts.get(what) ?? 0) + 1);

  if (bundle.resourceType !== "Bundle") { bundle.resourceType = "Bundle"; fixes.push("set resourceType Bundle"); }
  if (bundle.type !== "transaction") { bundle.type = "transaction"; fixes.push("set Bundle.type to transaction"); }
  if (!Array.isArray(bundle.entry)) bundle.entry = [];
  const entries: BundleEntry[] = bundle.entry.filter((e) => isObj(e));
  if (entries.length !== bundle.entry.length) { fixes.push("dropped malformed entries"); bundle.entry = entries; }

  // 1. fullUrls (never merge two entries) and the old-reference -> new-fullUrl map
  const map = new Map<string, string>();
  const used = new Set<string>();
  for (const e of entries) {
    const r = e.resource;
    const old = typeof e.fullUrl === "string" ? e.fullUrl : undefined;
    let url = old;
    if (!url || !UUID_URL.test(url) || used.has(url)) {
      url = `urn:uuid:${randomUUID()}`;
      bump(old === undefined ? "fullUrl added" : "fullUrl replaced");
    }
    e.fullUrl = url;
    used.add(url);
    const keys = [old];
    if (isObj(r) && typeof r.resourceType === "string" && typeof r.id === "string") keys.push(`${r.resourceType}/${r.id}`, r.id);
    for (const k of keys) if (k && !map.has(k)) map.set(k, url);
  }

  // 2. rewrite every `reference` string at any depth
  const rewrite = (node: Json) => {
    if (Array.isArray(node)) node.forEach(rewrite);
    else if (isObj(node)) {
      for (const [k, v] of Object.entries(node)) {
        if (k === "reference" && typeof v === "string") {
          const to = map.get(v);
          if (to && to !== v) { node[k] = to; bump("reference rewritten"); }
        } else rewrite(v);
      }
    }
  };

  const banned = scenario.bannedExtensionSuffixes;
  const clean = (node: Json) => {
    if (Array.isArray(node)) node.forEach(clean);
    else if (isObj(node)) {
      for (const key of ["extension", "modifierExtension"]) {
        if (!Array.isArray(node[key])) continue;
        const kept = node[key].filter((x: Json) => !(typeof x?.url === "string" && banned.some((s) => x.url.endsWith(s))));
        if (kept.length !== node[key].length) {
          for (let i = 0; i < node[key].length - kept.length; i++) bump("banned extension removed");
          if (kept.length) node[key] = kept; else delete node[key];
        }
      }
      if (node.identifier && typeof node.identifier === "object") {
        for (const id of [node.identifier].flat()) {
          if (isObj(id) && typeof id.system === "string" && EXAMPLE_SYSTEM.test(id.system)) {
            id.system = scenario.identifierSystem;
            bump("example identifier system replaced");
          }
        }
      }
      Object.values(node).forEach(clean);
    }
  };

  for (const e of entries) {
    const r = e.resource;
    if (!isObj(r)) continue;
    rewrite(r);
    if ("id" in r) { delete r.id; bump("resource id dropped"); }
    clean(r);

    const type = String(r.resourceType);
    if (!isObj(r.meta)) r.meta = {};
    const profile = scenario.profiles[type];
    if (profile && !(Array.isArray(r.meta.profile) && r.meta.profile.length === 1 && r.meta.profile[0] === profile)) {
      r.meta.profile = [profile];
      bump("meta.profile set");
    }
    if (r.meta.source !== config.sourceTag) { r.meta.source = config.sourceTag; bump("meta.source set"); }

    const req: Json = e.request;
    if (!isObj(req) || req.method !== "POST" || req.url !== type) {
      e.request = { method: "POST", url: type };
      bump("request set");
    }
  }

  for (const [what, n] of counts) fixes.push(n > 1 ? `${what} (${n}×)` : what);
  return { bundle, fixes };
}

// Reading an IG: its files, what a profile asks for, and everything a profile depends on. No LLM here.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import type { Json } from "./types.ts";

const CANONICAL_TYPES = new Set(["StructureDefinition", "ValueSet", "CodeSystem"]);
const bare = (url: string) => url.split("|")[0]!;
const readJson = (f: string): Json => JSON.parse(readFileSync(f, "utf8"));

/** Profiles, ValueSets and CodeSystems of one package folder, by url. Files are read when asked for. */
export class Package {
  private files = new Map<string, string>();
  private cache = new Map<string, Json>();
  readonly resources: { url: string; type: string }[] = [];
  readonly manifest: Json;

  constructor(readonly dir: string) {
    this.manifest = existsSync(join(dir, "package.json")) ? readJson(join(dir, "package.json")) : {};
    const add = (file: string, url?: string, type?: string) => {
      if (!url || !type || !CANONICAL_TYPES.has(type) || this.files.has(url)) return;
      this.files.set(url, file);
      this.resources.push({ url, type });
    };
    const names = new Set(readdirSync(dir).filter((f) => f.endsWith(".json") && lstatSync(join(dir, f)).isFile()));
    if (names.has(".index.json")) {
      for (const f of readJson(join(dir, ".index.json")).files ?? []) if (names.has(f.filename)) add(f.filename, f.url, f.resourceType);
    } else {
      for (const f of names) { const r = readJson(join(dir, f)); add(f, r.url, r.resourceType); }
    }
  }

  get(url: string): Json | undefined {
    const key = bare(url), file = this.files.get(key);
    if (!file) return undefined;
    let r = this.cache.get(key);
    if (!r) this.cache.set(key, (r = readJson(join(this.dir, file))));
    return r;
  }
}

/** The IG plus the packages it depends on, as far as the validator has downloaded them. */
export class Ig {
  readonly deps: Package[] = [];
  private snapshots = new Map<string, Json>();

  constructor(readonly own: Package, cacheDir = config.fhirCacheDir) {
    const seen = new Set<string>();
    const queue: Json[] = [{ "hl7.fhir.r4.core": "4.0.1", ...own.manifest.dependencies }];
    while (queue.length) {
      for (const [name, version] of Object.entries(queue.shift()!)) {
        const id = `${name}#${version}`, dir = join(cacheDir, id, "package");
        if (seen.has(id) || !existsSync(dir)) continue;
        seen.add(id);
        const p = new Package(dir);
        this.deps.push(p);
        queue.push(p.manifest.dependencies ?? {});
      }
    }
  }

  get(url: string): Json | undefined {
    for (const p of [this.own, ...this.deps]) { const r = p.get(url); if (r) return r; }
    return undefined;
  }

  /** Profiles on resources (no extensions, data types or documents). */
  profiles(): Json[] {
    return this.own.resources.filter((r) => r.type === "StructureDefinition").map((r) => this.own.get(r.url)!)
      .filter((sd) => sd.kind === "resource" && sd.derivation === "constraint" && !sd.abstract && sd.status !== "retired" && !["Bundle", "Composition"].includes(sd.type))
      .sort((a, b) => Number(b.type === "Patient") - Number(a.type === "Patient") || String(a.type + a.name).localeCompare(b.type + b.name));
  }

  setSnapshot(sd: Json) { this.snapshots.set(bare(sd.url), sd); }
  withSnapshot(url: string): Json | undefined { return this.snapshots.get(bare(url)) ?? this.get(url); }
}

const FIXED = /^(fixed|pattern)[A-Z]/;
const parentOf = (id: string) => id.slice(0, id.lastIndexOf("."));
const fixedOf = (el: Json) => { const k = Object.keys(el).find((x) => FIXED.test(x)); return k ? el[k] : undefined; };

/** The elements that matter for writing a resource: required, must-support, fixed, or mentioned by the profile itself. */
export function keyElements(sd: Json): Json[] {
  const touched = new Set<string>();
  for (const el of sd.differential?.element ?? []) {
    for (let id = String(el.id ?? el.path); id.includes("."); id = parentOf(id)) touched.add(id);
  }
  const kept = new Set<string>([sd.type]);
  return (sd.snapshot?.element ?? sd.differential?.element ?? []).filter((el: Json) => {
    const id = String(el.id ?? el.path);
    if (!id.includes(".") || el.max === "0" || !kept.has(parentOf(id))) return false;
    if (!((el.min ?? 0) > 0 || el.mustSupport || touched.has(id) || fixedOf(el) !== undefined)) return false;
    kept.add(id);
    return true;
  });
}

export interface ProfileSummary { url: string; type: string; name: string; description: string; needs: string[] }

/** What the profile always requires, in words, for the person choosing it. */
export function summarize(sd: Json): ProfileSummary {
  const needs = keyElements(sd)
    .filter((el) => (el.min ?? 0) > 0 && parentOf(String(el.id)) === sd.type)
    .map((el) => {
      const id = String(el.id).slice(sd.type.length + 1).replace("[x]", "");
      const slice = id.split(":")[1];
      return slice ? `${slice.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()} (${id.split(":")[0]})` : id;
    });
  // "identifier" adds nothing next to "licence (identifier)".
  const sliced = new Set(needs.map((n) => /\((.+)\)$/.exec(n)?.[1]));
  return {
    url: sd.url, type: sd.type, name: sd.title || sd.name, description: String(sd.description ?? "").replace(/\s+/g, " ").slice(0, 300),
    needs: needs.filter((n) => !sliced.has(n)),
  };
}

export interface CodeOptions { codes: { system: string; code: string; display?: string }[]; total?: number }

/** The codes of a ValueSet that only lists codes or takes whole CodeSystems from this IG; undefined when a terminology server must answer. */
export function localCodes(ig: Ig, url: string): CodeOptions | undefined {
  const vs = ig.get(url);
  if (!vs?.compose?.include || vs.compose.exclude) return undefined;
  const codes: CodeOptions["codes"] = [];
  const walk = (system: string, concepts: Json[]) => { for (const c of concepts) { codes.push({ system, code: c.code, display: c.display }); walk(system, c.concept ?? []); } };
  for (const inc of vs.compose.include) {
    if (inc.valueSet || inc.filter || !inc.system) return undefined;
    const cs = ig.get(inc.system);
    if (inc.concept) {
      const names = new Map<string, string>();
      const index = (list: Json[]) => { for (const c of list) { names.set(c.code, c.display); index(c.concept ?? []); } };
      index(cs?.concept ?? []);
      for (const c of inc.concept) codes.push({ system: inc.system, code: c.code, display: names.get(c.code) ?? c.display });
    } else {
      if (cs?.content !== "complete" || !cs.concept) return undefined;
      walk(inc.system, cs.concept);
    }
  }
  return { codes, total: codes.length };
}

const BORING_SETS = /ValueSet\/(languages|all-languages|mimetypes|resource-types|units-of-time|currencies)$/;

/** ValueSets bound in these profiles and their extensions, strongest use first. */
export function boundValueSets(ig: Ig, urls: string[]): string[] {
  const out = new Set<string>();
  for (const sd of withExtensions(ig, urls)) {
    for (const el of keyElements(sd)) {
      const b = el.binding;
      if (b?.valueSet && b.strength !== "example" && !BORING_SETS.test(bare(b.valueSet))) out.add(bare(b.valueSet));
    }
  }
  return [...out];
}

/** The profiles followed by the extensions they use. */
export function withExtensions(ig: Ig, urls: string[]): Json[] {
  const out: Json[] = [], seen = new Set<string>(), queue = [...urls];
  while (queue.length && out.length < 60) {
    const url = bare(queue.shift()!);
    if (seen.has(url)) continue;
    seen.add(url);
    const sd = ig.withSnapshot(url);
    if (!sd) continue;
    out.push(sd);
    for (const el of keyElements(sd)) {
      for (const t of el.type ?? []) if (t.code === "Extension") queue.push(...(t.profile ?? []));
    }
  }
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** One profile as text for the LLM. */
export function describeProfile(sd: Json, maxChars = 9000): string {
  const lines = keyElements(sd).map((el) => {
    const types = (el.type ?? []).map((t: Json) => {
      const target = [...(t.profile ?? []), ...(t.targetProfile ?? [])].map(bare);
      return t.code?.startsWith("http://hl7.org/fhirpath") ? "string" : target.length ? `${t.code}(${target.join(" | ")})` : t.code;
    }).join(" or ");
    const fixed = fixedOf(el);
    return [
      `- ${el.id} ${el.min ?? 0}..${el.max ?? "*"}`, types && ` ${types}`, fixed !== undefined && ` = ${clip(JSON.stringify(fixed), 300)}`,
      el.binding?.valueSet && `; codes (${el.binding.strength}): ${bare(el.binding.valueSet)}`,
      el.slicing && `; sliced by ${(el.slicing.discriminator ?? []).map((d: Json) => `${d.type} ${d.path}`).join(", ")}${el.slicing.rules === "closed" ? ", closed" : ""}`,
      el.short && `; ${clip(el.short, 120)}`,
    ].filter(Boolean).join("");
  });
  const rules = (sd.differential?.element ?? []).flatMap((el: Json) => (el.constraint ?? []).filter((c: Json) => c.severity === "error").map((c: Json) => `- rule ${c.key} on ${el.id}: ${clip(c.human ?? c.expression ?? "", 300)}`));
  const head = `${sd.type === "Extension" ? "Extension" : `Profile on ${sd.type}`}: ${sd.title || sd.name}\nurl: ${sd.url}`;
  return clip([head, ...rules, ...lines].join("\n"), maxChars);
}

/** Packages Aidbox already has or gets from its terminology server. */
const IN_AIDBOX = /^(hl7\.fhir\.r4\.core|hl7\.fhir\.us\.core|hl7\.terminology.*|hl7\.fhir\.uv\.extensions.*)$/;

/** Everything the chosen profiles need, dependencies first, for uploading to Aidbox. */
export function closure(ig: Ig, urls: string[], limit = 300): Json[] {
  const packages = [ig.own, ...ig.deps.filter((p) => !IN_AIDBOX.test(p.manifest.name ?? ""))];
  const find = (url: string) => { for (const p of packages) { const r = p.get(url); if (r) return r; } return undefined; };
  const out: Json[] = [], seen = new Set<string>();
  const visit = (url?: string) => {
    if (!url || seen.has(bare(url)) || seen.size >= limit) return;
    seen.add(bare(url));
    const r = find(url);
    if (!r) return;
    if (r.resourceType === "StructureDefinition") {
      visit(r.baseDefinition);
      for (const el of r.snapshot?.element ?? r.differential?.element ?? []) {
        visit(el.binding?.valueSet);
        for (const t of el.type ?? []) for (const u of t.profile ?? []) visit(u);
      }
    } else if (r.resourceType === "ValueSet") {
      for (const inc of [...(r.compose?.include ?? []), ...(r.compose?.exclude ?? [])]) { visit(inc.system); (inc.valueSet ?? []).forEach(visit); }
    } else visit(r.supplements);
    out.push(r);
  };
  urls.forEach(visit);
  return out;
}

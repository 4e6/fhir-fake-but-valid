// The user's own IGs: load one from the FHIR registry or a file, or have Claude write one from a description.
// Each lives in igs/<id>/: ig.json (status and what the page shows), package/ (the IG), and, once patients can be planned
// for it, the scenario files. One job runs at a time, and never during a run, because the validator is shared.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { putCanonical } from "./aidbox.ts";
import { config, ROOT } from "./config.ts";
import { template } from "./generator.ts";
import { closure, Ig, localCodes, Package, summarize, type ProfileSummary } from "./igPackage.ts";
import { completeJson, selectBackend } from "./llm/index.ts";
import { buildScenario } from "./recipe.ts";
import type { Json, LlmBackend, PaletteEntry, ScenarioConfig, ValidationIssue } from "./types.ts";
import { isError, loadIg, snapshot, validateResource } from "./validator.ts";

export interface IgRecord {
  id: string;
  title: string;
  origin: "registry" | "upload" | "created";
  /** registry: name#version. */
  package?: string;
  /** created: what the user asked for. */
  description?: string;
  /** working: see `step`. choose: pick profiles and describe patients. ready: it's in the scenario list. */
  status: "working" | "choose" | "ready" | "failed";
  step: string;
  error?: string;
  profiles: (ProfileSummary & { codes?: { name: string; list: string[] }[] })[];
  chosen: string[];
  population: string;
  /** Profiles, ValueSets and CodeSystems Aidbox refused. */
  aidboxRefused?: { resource: string; reason: string }[];
  createdAt: string;
}

/** A request the user can fix. */
export class BadRequest extends Error {}

export interface IgDeps {
  backend(): Promise<LlmBackend>;
  loadIg: typeof loadIg;
  snapshot: typeof snapshot;
  validateResource: typeof validateResource;
  putCanonical: typeof putCanonical;
  fetch: (url: string) => Promise<Response>;
}
const realDeps: IgDeps = {
  backend: () => selectBackend(), loadIg, snapshot, validateResource, putCanonical,
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(config.serviceTimeoutMs) }),
};

const CREATED_BASE = "https://fake-but-valid.test/ig/";
export const MAX_PACKAGE_BYTES = 60_000_000;
const ID = /^[a-z0-9][a-z0-9-]{0,60}$/;
const dirOf = (id: string) => join(config.igsDir, id);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function readIg(id: string): IgRecord | undefined {
  if (!ID.test(id)) return undefined;
  try { return JSON.parse(readFileSync(join(dirOf(id), "ig.json"), "utf8")); } catch { return undefined; }
}

export function listIgs(): IgRecord[] {
  if (!existsSync(config.igsDir)) return [];
  return readdirSync(config.igsDir).map(readIg).filter((r) => r !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function save(r: IgRecord) {
  const f = join(dirOf(r.id), "ig.json");
  writeFileSync(f + ".tmp", JSON.stringify(r, null, 2));
  renameSync(f + ".tmp", f); // the page may be reading it
}

/** After a restart nothing is working on these any more. */
export function closeInterrupted() {
  for (const r of listIgs()) if (r.status === "working") save({ ...r, status: "failed", step: "", error: "The web page was restarted while this was in progress" });
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "ig";

function newRecord(name: string, r: Pick<IgRecord, "title" | "origin" | "package" | "description" | "step">): IgRecord {
  mkdirSync(config.igsDir, { recursive: true });
  let id = slug(name);
  for (let i = 2; existsSync(dirOf(id)) || existsSync(join(ROOT, "scenarios", id)); i++) id = `${slug(name)}-${i}`;
  mkdirSync(dirOf(id));
  const rec: IgRecord = { id, status: "working", profiles: [], chosen: [], population: "", createdAt: new Date().toISOString(), ...r };
  save(rec);
  return rec;
}

/** What the validator is told to load: a package id, or a folder or file this app wrote. */
const sourcePath = (source: string) => (source.includes("#") ? source : join(config.igsDir, source));

// ---- loading ---------------------------------------------------------------

export function parsePackageId(text: string): { name: string; version?: string } {
  const m = /^([a-z0-9]+(?:[.-][a-z0-9]+)+)(?:[#@]([0-9A-Za-z][0-9A-Za-z.+-]*))?$/.exec(text.trim());
  if (!m) throw new BadRequest('Enter a package name such as "hl7.fhir.uv.ips", optionally with a version: "hl7.fhir.uv.ips#2.0.1"');
  return { name: m[1]!, ...(m[2] ? { version: m[2] } : {}) };
}

const newer = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true }) > 0;

/** Refuses what this tool or the demo's validator can't take. */
export function checkManifest(m: Json) {
  const versions: string[] = [m.fhirVersions ?? m["fhir-version-list"] ?? []].flat();
  if (versions.length && !versions.some((v) => String(v).startsWith("4.0"))) throw new Error(`This IG is for FHIR ${versions.join(", ")}; this tool works with R4 (4.0.1)`);
  // The validator keeps one US Core for everyone, the newest, and the built-in scenario is checked against 9.0.0.
  const usCore = m.name === "hl7.fhir.us.core" ? m.version : m.dependencies?.["hl7.fhir.us.core"];
  if (usCore && newer(usCore, "9.0.0")) throw new Error(`This IG brings US Core ${usCore}, which would replace the 9.0.0 that the built-in scenario uses`);
}

async function unpack(id: string, bytes: Uint8Array): Promise<Package> {
  if (bytes.byteLength > MAX_PACKAGE_BYTES) throw new Error("The package is larger than 60 MB");
  const dir = dirOf(id);
  writeFileSync(join(dir, "package.tgz"), bytes);
  // Only the JSON files directly in package/; examples and other folders aren't needed.
  const p = Bun.spawn(["tar", "-xzf", "package.tgz", "package"], { cwd: dir, stdout: "ignore", stderr: "pipe", env: { PATH: "/usr/bin:/bin" } });
  const err = await new Response(p.stderr).text();
  // lstat: a link in the archive could point at any file on this computer.
  const real = lstatSync(join(dir, "package"), { throwIfNoEntry: false })?.isDirectory() && lstatSync(join(dir, "package", "package.json"), { throwIfNoEntry: false })?.isFile();
  if ((await p.exited) !== 0 || !real) throw new Error(`This isn't a FHIR package (.tgz with package/package.json)${err ? `: ${err.slice(0, 200)}` : ""}`);
  const pkg = new Package(join(dir, "package"));
  checkManifest(pkg.manifest);
  return pkg;
}

/** Loads it into the validator and lists its profiles. */
async function openIg(r: IgRecord, pkg: Package, source: string, deps: IgDeps): Promise<Ig> {
  r.step = "Loading it into the validator"; save(r);
  await deps.loadIg(sourcePath(source));
  const ig = new Ig(pkg);
  for (const d of ig.deps) { // brought in indirectly; only visible once the validator has downloaded it
    try { checkManifest({ name: d.manifest.name, version: d.manifest.version }); }
    catch (e) { throw new Error(`${msg(e)}. Restart the validator (${config.advice.validatorRestart}) before the next run of the built-in scenario`); }
  }
  const profiles = ig.profiles();
  if (!profiles.length) throw new Error("This IG has no profiles on resources, so there is nothing to generate");
  writeFileSync(join(dirOf(r.id), "source.txt"), source);
  r.profiles = profiles.map(summarize);
  return ig;
}

async function loadFromRegistry(r: IgRecord, name: string, version: string | undefined, deps: IgDeps) {
  if (!version) {
    const res = await deps.fetch(`${config.registryUrl}/${name}`);
    if (!res.ok) throw new Error(res.status === 404 ? `The FHIR registry has no package "${name}"` : `The FHIR registry answered with HTTP ${res.status}`);
    const info: Json = await res.json();
    version = info["dist-tags"]?.latest;
    if (!version) throw new Error(`The FHIR registry has no released version of "${name}"`);
    parsePackageId(`${name}#${version}`);
  }
  r.package = `${name}#${version}`; r.step = `Downloading ${r.package}`; save(r);
  const res = await deps.fetch(`${config.registryUrl}/${name}/${version}`);
  if (!res.ok) throw new Error(`The FHIR registry has no "${r.package}" (HTTP ${res.status})`);
  const pkg = await unpack(r.id, new Uint8Array(await res.arrayBuffer()));
  r.title = String(pkg.manifest.title || pkg.manifest.name).slice(0, 80) + ` ${version}`;
  await openIg(r, pkg, r.package, deps);
}

async function loadFromUpload(r: IgRecord, bytes: Uint8Array, deps: IgDeps) {
  const pkg = await unpack(r.id, bytes);
  const { name, version, title } = pkg.manifest;
  r.title = `${String(title || name).slice(0, 80)} ${version ?? ""}`.trim();
  // The file itself doesn't bring its dependencies.
  for (const [dep, v] of Object.entries(pkg.manifest.dependencies ?? {})) {
    if (dep === "hl7.fhir.r4.core") continue;
    try { parsePackageId(`${dep}#${v}`); } catch { throw new Error(`Unusual dependency "${dep}#${v}" in package.json`); }
    r.step = `Loading ${dep}#${v}`; save(r);
    await deps.loadIg(`${dep}#${v}`);
  }
  await openIg(r, pkg, `${r.id}/package.tgz`, deps);
}

// ---- creating --------------------------------------------------------------

interface Draft { name: string; title: string; population: string; resources: Json[] }

/** Everything wrong with Claude's answer that would be unsafe or useless to hand to the validator. */
export function draftProblems(d: Json): string[] {
  if (!d || typeof d !== "object" || !Array.isArray(d.resources)) return ["The answer has no `resources` list"];
  const out: string[] = [], seen = new Set<string>();
  for (const [i, r] of d.resources.entries()) {
    const at = `${r?.resourceType ?? "?"}/${r?.id ?? i}`;
    if (!["CodeSystem", "ValueSet", "StructureDefinition"].includes(r?.resourceType)) { out.push(`${at}: only CodeSystem, ValueSet and StructureDefinition are allowed`); continue; }
    if (!/^[A-Za-z0-9-]{1,64}$/.test(r.id ?? "")) out.push(`${at}: the id must be 1 to 64 letters, digits or hyphens`);
    // Another url could replace a real IG's profile in the shared validator.
    if (!String(r.url ?? "").startsWith(`${CREATED_BASE}THIS-IG/`)) out.push(`${at}: the url must start with ${CREATED_BASE}THIS-IG/`);
    if (seen.has(at) || seen.has(r.url)) out.push(`${at}: repeated id or url`);
    seen.add(at).add(r.url);
    if (r.resourceType === "StructureDefinition" && !Array.isArray(r.differential?.element)) out.push(`${at}: the differential is missing`);
  }
  const profiles = d.resources.filter((r: Json) => r?.resourceType === "StructureDefinition" && r.type !== "Extension");
  if (profiles.filter((r: Json) => r.type === "Patient").length !== 1) out.push("There must be exactly one Patient profile");
  return out;
}

/** The name is only known once Claude has answered, so the real address replaces the placeholder here. */
export function fillBase(resources: Json[], id: string): Json[] {
  return JSON.parse(JSON.stringify(resources).replaceAll(`${CREATED_BASE}THIS-IG`, `${CREATED_BASE}${id}`));
}

function writePackage(id: string, resources: Json[]): Package {
  const dir = join(dirOf(id), "package");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  for (const r of resources) writeFileSync(join(dir, `${r.resourceType}-${r.id}.json`), JSON.stringify(r, null, 2));
  return new Package(dir);
}

async function create(r: IgRecord, description: string, deps: IgDeps) {
  const backend = await logged(r.id, await deps.backend());
  const system = await template("ig-create.md");
  let draft: Draft | undefined, errors: string[] = [];
  for (let round = 0; round <= config.maxRepairs; round++) {
    r.step = round ? `Claude is fixing ${errors.length} problem${errors.length === 1 ? "" : "s"} the checks found` : "Claude is writing the profiles and code lists (about a minute)"; save(r);
    const user = !round ? `Description:\n<description>\n${description}\n</description>`
      : (await template("ig-create-repair.md")).replace("{{description}}", () => description).replace("{{guide}}", () => JSON.stringify(draft)).replace("{{errors}}", () => errors.join("\n"));
    draft = (await completeJson(backend, { role: round ? "repairer" : "generator", system, user, maxTokens: config.maxTokens })) as Draft;
    errors = draftProblems(draft);
    if (errors.length) continue;
    r.title = String(draft.title || draft.name || r.title).slice(0, 80);
    r.step = "The HL7 validator is checking the new IG"; save(r);
    const resources = fillBase(draft.resources, r.id);
    const pkg = writePackage(r.id, resources);
    await deps.loadIg(sourcePath(`${r.id}/package`));
    for (const x of resources) {
      const issues = (await deps.validateResource(x)).filter(isError);
      errors.push(...issues.map((i: ValidationIssue) => `${x.resourceType}/${x.id}, ${i.expression}: ${i.message}`));
    }
    if (errors.length) continue;

    const ig = await openIg(r, pkg, `${r.id}/package`, deps);
    for (const p of ig.profiles()) {
      try { await deps.snapshot(p); } catch (e) { errors.push(`StructureDefinition/${p.id}: ${msg(e)}`); }
      const empty = await deps.validateResource({ resourceType: p.type, meta: { profile: [p.url] } });
      if (empty.some((i) => i.messageId.startsWith("VALIDATION_VAL_PROFILE_UNKNOWN"))) throw new Error(`The validator doesn't use the new profile ${p.name}`);
    }
    if (errors.length) continue;
    r.chosen = r.profiles.map((p) => p.url);
    r.population = String(draft.population ?? "").slice(0, 2000);
    r.profiles = ig.profiles().map((sd) => ({ ...summarize(sd), codes: codeLists(ig, sd) }));
    return;
  }
  throw new Error(`The new IG still has problems after ${config.maxRepairs} fixes: ${errors.slice(0, 3).join("; ").slice(0, 600)}`);
}

/** The organization's own code lists, for the review. */
function codeLists(ig: Ig, profile: Json): { name: string; list: string[] }[] {
  const out = new Map<string, string[]>();
  for (const sd of [profile, ...closure(ig, [profile.url]).filter((x) => x.type === "Extension")]) {
    for (const el of sd.differential?.element ?? []) {
      const url = el.binding?.valueSet?.split("|")[0];
      const vs = url && ig.own.get(url), codes = vs && localCodes(ig, url);
      if (codes) out.set(vs.title || vs.name, codes.codes.map((c: { code: string; display?: string }) => c.display ?? c.code));
    }
  }
  return [...out].map(([name, list]) => ({ name, list }));
}

// ---- getting ready for patients ---------------------------------------------

async function prepare(r: IgRecord, deps: IgDeps) {
  const dir = dirOf(r.id);
  const source = readFileSync(join(dir, "source.txt"), "utf8");
  r.step = "Loading it into the validator"; save(r);
  await deps.loadIg(sourcePath(source));
  const ig = new Ig(new Package(join(dir, "package")));
  for (const url of withoutSnapshot(ig, r.chosen)) ig.setSnapshot(await deps.snapshot(ig.get(url)!));
  r.step = "Claude is working out what each patient needs (about a minute)"; save(r);
  const s = await buildScenario(await logged(r.id, await deps.backend()), ig, { name: r.id, title: r.title, source, profiles: r.chosen, population: r.population });

  await useValidatorsNames(s.palette, deps);

  r.step = "Uploading the profiles to Aidbox"; save(r);
  const uploads = aidboxIds(closure(ig, r.chosen), r.origin === "created");
  writeFileSync(join(dir, "aidbox.json"), JSON.stringify(uploads));
  r.aidboxRefused = await upload(uploads, deps);

  const write = (f: string, data: unknown) => writeFileSync(join(dir, f), typeof data === "string" ? data : JSON.stringify(data, null, 2));
  write("guide.md", s.guide); write("scenario.md", s.text); write("palette.json", s.palette); write("recipe.json", s.recipe);
  write("scenario.json", s.config); // last: it makes the scenario appear in the list
}

/**
 * The terminology server's name for a code isn't always one the validator accepts (vaccine codes, for example), and the
 * validator decides. So it's asked about the whole palette at once, and its wording wins.
 */
export async function useValidatorsNames(palette: PaletteEntry[], deps: Pick<IgDeps, "validateResource">) {
  const entry = palette.map(({ system, code, display }) => ({ fullUrl: `urn:uuid:${randomUUID()}`, resource: { resourceType: "Basic", code: { coding: [{ system, code, display }] } } }));
  for (const i of (await deps.validateResource({ resourceType: "Bundle", type: "collection", entry })).filter(isError)) {
    const name = acceptedName(i.message), p = i.entryIndex === undefined ? undefined : palette[i.entryIndex];
    if (name && p) p.display = name;
  }
}

/** The first name in a message like: Invalid display 'x' for 'system#code'. Valid displays for 'en': 'y' (en) */
export function acceptedName(message: string): string | undefined {
  const rest = /Valid display(.*)$/s.exec(message)?.[1]?.replace(/ for '[a-z-]+'/i, "");
  return rest && /'(.+?)'(?= \(|,| or |\.|$)/.exec(rest)?.[1];
}

/**
 * Aidbox finds no codes when a CodeSystem and a ValueSet share an id, which many IGs do, so the ValueSet gets another one.
 * Ids of a created IG are short words, so all of them get a prefix that keeps clear of what's already in that Aidbox.
 */
export function aidboxIds(resources: Json[], created: boolean): Json[] {
  const systems = new Set(resources.filter((x) => x.resourceType === "CodeSystem").map((x) => x.id));
  return resources.map(({ extension: _, ...x }: Json) => { // its extensions are about the document (owner, maturity); Aidbox refuses some
    const id = x.resourceType === "ValueSet" && systems.has(x.id) ? `${x.id.slice(0, 61)}-vs` : x.id;
    return { ...x, id: created ? `fbv-${createHash("sha1").update(x.url).digest("hex").slice(0, 8)}-${x.id}`.slice(0, 64) : id };
  });
}

/** Chosen profiles, and the extensions they use, that only come with a differential. */
function withoutSnapshot(ig: Ig, urls: string[]): string[] {
  return closure(ig, urls).filter((x) => x.resourceType === "StructureDefinition" && !x.snapshot).map((x) => x.url);
}

async function upload(resources: Json[], deps: Pick<IgDeps, "putCanonical">): Promise<{ resource: string; reason: string }[]> {
  const refused: { resource: string; reason: string }[] = [];
  for (const x of resources) {
    const reason = await deps.putCanonical(x);
    if (reason) refused.push({ resource: `${x.resourceType} ${x.title || x.name || x.id}`, reason: reason.slice(0, 300) });
  }
  return refused;
}

export const refusedNote = (refused: { resource: string; reason: string }[]) =>
  `Aidbox refused ${refused.length} of this IG's files, so it stores these patients without checking them fully; the HL7 validator still checks everything. First one: ${refused[0]!.resource}: ${refused[0]!.reason}`;

/** Before every run: both servers may have been restarted since the IG was added. */
export async function prepareIg(cfg: ScenarioConfig, deps: Pick<IgDeps, "loadIg" | "putCanonical" | "validateResource"> = realDeps, o: { skipUpload?: boolean } = {}): Promise<string | undefined> {
  await deps.loadIg(sourcePath(cfg.igSource!));
  const wanted = [...Object.entries(cfg.profiles), ...Object.entries(cfg.multiProfiles ?? {}).flatMap(([t, urls]) => urls.map((u) => [t, u] as const))];
  for (const [resourceType, url] of wanted) {
    const issues = await deps.validateResource({ resourceType, meta: { profile: [url] } });
    if (issues.some((i) => i.messageId.startsWith("VALIDATION_VAL_PROFILE_UNKNOWN"))) throw new Error(`The validator doesn't know ${url}, even after loading the IG`);
  }
  if (o.skipUpload) return undefined; // the validator part is done; nothing goes to Aidbox
  const refused = await upload(JSON.parse(readFileSync(join(dirOf(cfg.name), "aidbox.json"), "utf8")), deps);
  return refused.length ? refusedNote(refused) : undefined;
}

async function logged(id: string, backend: LlmBackend): Promise<LlmBackend> {
  return {
    name: backend.name,
    async complete(req) {
      const t = Date.now();
      const res = await backend.complete(req);
      const line = JSON.stringify({ role: req.role, seconds: (Date.now() - t) / 1000, ...res.usage, stopReason: res.stopReason });
      writeFileSync(join(dirOf(id), "usage.jsonl"), line + "\n", { flag: "a" });
      return res;
    },
  };
}

// ---- jobs ------------------------------------------------------------------

export interface Job { record: IgRecord; done: Promise<IgRecord> }

function start(r: IgRecord, next: IgRecord["status"], work: () => Promise<void>): Job {
  const done = (async () => {
    try { await work(); r.status = next; r.step = ""; delete r.error; }
    catch (e) { r.status = "failed"; r.step = ""; r.error = msg(e).slice(0, 1000); }
    save(r);
    return r;
  })();
  return { record: r, done };
}

export function startLoad(text: string, deps = realDeps): Job {
  const { name, version } = parsePackageId(text);
  const r = newRecord(name, { title: text.trim(), origin: "registry", step: "Looking it up in the FHIR registry" });
  return start(r, "choose", () => loadFromRegistry(r, name, version, deps));
}

export function startUpload(fileName: string, bytes: Uint8Array, deps = realDeps): Job {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new BadRequest("Choose a FHIR package file (.tgz)");
  const r = newRecord(fileName.replace(/\.(tgz|tar\.gz)$/i, ""), { title: fileName.slice(0, 80), origin: "upload", step: "Unpacking" });
  return start(r, "choose", () => loadFromUpload(r, bytes, deps));
}

export function startCreate(description: string, deps = realDeps): Job {
  const text = description.trim();
  if (text.length < 20) throw new BadRequest("Describe in a sentence or two what data the IG is about");
  if (text.length > 6000) throw new BadRequest("The description is too long (6,000 characters at most)");
  const r = newRecord(text.split(/\s+/).slice(0, 5).join(" "), { title: text.slice(0, 60), origin: "created", description: text, step: "Starting" });
  return start(r, "choose", () => create(r, text, deps));
}

export function startPrepare(id: string, profiles: unknown, population: unknown, deps = realDeps): Job {
  const r = readIg(id);
  if (!r || !existsSync(join(dirOf(id), "source.txt"))) throw new BadRequest("This IG isn't loaded");
  if (r.status === "working") throw new BadRequest("This IG is still being worked on");
  const known = new Set(r.profiles.map((p) => p.url));
  if (!Array.isArray(profiles) || !profiles.length || !profiles.every((p) => known.has(p))) throw new BadRequest("Choose at least one of the IG's profiles");
  if (profiles.length > 8) throw new BadRequest("Choose at most 8 profiles");
  if (r.profiles.filter((p) => profiles.includes(p.url) && p.type === "Patient").length > 1) throw new BadRequest("Choose only one Patient profile");
  if (typeof population !== "string" || population.length > 2000) throw new BadRequest("Describe the patients in at most 2,000 characters");
  Object.assign(r, { chosen: [...new Set(profiles)], population: population.trim(), status: "working", step: "Starting" });
  save(r);
  return start(r, "ready", () => prepare(r, deps));
}

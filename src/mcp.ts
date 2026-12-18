// The MCP server: lets the user's own agent load IGs, write and edit the generator functions, run them and read the results.
// Thin on purpose: the work is done by the same modules the page uses. Loaded on first use, so a missing package only breaks /mcp.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { builderPrompt } from "./builder.ts";
import { config } from "./config.ts";
import { isSafeRunId } from "./events.ts";
import { applyEdit, isStale, namesOf, NAME, readGenerator, versionsOf, writeGenerator, type NamedGenerator } from "./generators.ts";
import type * as realIgs from "./igs.ts";
import type { Deps, StartOpts } from "./pipeline.ts";
import { askText, sketchSchemaText } from "./population.ts";
import type { Scenario } from "./scenarios.ts";
import type { Json } from "./types.ts";

export interface McpApi {
  deps(): Promise<Deps>;
  runsDir: string;
  igs: Pick<typeof realIgs, "listIgs" | "readIg" | "startLoad" | "startUpload" | "startCreate" | "startPrepare">;
  /** Why the validator is in use, or undefined when it's free. */
  busy(): { error: string; runId?: string; igId?: string } | undefined;
  beginRun(o: Omit<StartOpts, "runsDir">): { runId: string; done: Promise<unknown> };
  beginIg(begin: () => realIgs.Job): { id: string } | { error: string; status: number };
  scenarios(): Promise<{ name: string; title: string }[]>;
}

const INSTRUCTIONS = `Fake but Valid makes synthetic FHIR patients that pass an IG's validator. Here you write the two JavaScript functions that do it, and the app runs them.
The loop: list_igs -> get_authoring_guide (once per scenario) or get_generator "default" -> save_generator -> run_generator -> get_run -> fix the code (save_generator with "from" and "edits") -> run again.
Results are files: get_run gives their paths, so analyze the patients with your own tools (jq, a script). Nothing is returned in bulk.
run_generator with load=true writes the patients to the user's Aidbox: do that only when the user asks. This app makes no Claude call in this loop.`;

const MAX = 24_000;
const ok = (text: string) => ({ content: [{ type: "text" as const, text: text.length > MAX ? text.slice(0, MAX) + "\n[cut: the result was too long]" : text }] });
const bad = (text: string) => ({ ...ok(text), isError: true as const });
const j = (x: unknown) => JSON.stringify(x, null, 1);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const readJson = (f: string): Json => JSON.parse(readFileSync(f, "utf8"));

export async function handleMcp(req: Request, api: McpApi): Promise<Response> {
  // A new server and transport for every request: no sessions to keep, and nothing shared between agents.
  const server = buildServer(api);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}

async function scenarioOf(api: McpApi, name: string): Promise<Scenario | string> {
  const names = (await api.scenarios()).map((s) => s.name);
  if (!names.includes(name)) return `Unknown scenario "${name}". Available: ${names.join(", ")}.`;
  return (await api.deps()).loadScenario(name);
}

function stale(g: NamedGenerator, now: boolean): string {
  return now ? "\nWARNING: the scenario or the app changed after this generator was saved, so it may no longer fit. Run it and read get_run; if it fails, get_authoring_guide again." : "";
}

function buildServer(api: McpApi) {
  const s = new McpServer({ name: "fake-but-valid", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  s.registerTool("list_igs", {
    description: "Lists the scenarios you can generate patients for (each is an IG with a description of the patients), with the generators saved for each, and the IGs still being set up. Start here.",
  }, async () => {
    const scenarios = await Promise.all((await api.scenarios()).map(async (sc) => ({
      scenario: sc.name, title: sc.title,
      generators: [...(readGenerator(sc.name, "default") instanceof Object ? ["default (read-only)"] : []), ...namesOf(sc.name).map((n) => `${n} (versions ${versionsOf(sc.name, n).join(", ")})`)],
    })));
    const settingUp = api.igs.listIgs().filter((r) => r.status !== "ready").map((r) => ({ id: r.id, title: r.title, status: r.status, step: r.step, error: r.error }));
    return ok(j({ scenarios, igsBeingSetUp: settingUp }));
  });

  s.registerTool("load_ig", {
    description: "Loads an IG into the app, from the FHIR package registry (package: \"hl7.fhir.us.mcode\" or \"name#version\") or from a local .tgz file (file: an absolute path). It starts a job and returns its id: poll get_ig. When the state is \"choose\", the IG still needs prepare_ig before it is a scenario. Only one IG job or run at a time."
      + " Loading changes what the validator knows, so don't do it while the user is running a demo.",
    inputSchema: { package: z.string().optional().describe("Registry name, optionally with #version"), file: z.string().optional().describe("Absolute path to a .tgz or .gz FHIR package") },
  }, async ({ package: pkg, file }) => {
    if (!!pkg === !!file) return bad("Give exactly one of package or file.");
    let begin: () => realIgs.Job;
    if (pkg) begin = () => api.igs.startLoad(pkg);
    else {
      const path = resolve(file!);
      if (!/\.(tgz|gz)$/i.test(path)) return bad("The file must end in .tgz or .gz.");
      let st; try { st = lstatSync(path); } catch { return bad(`No file at ${path}.${config.inContainer ? ` The app runs in a container and only sees some folders: copy the file into ${config.igsDir} and give that path.` : ""}`); }
      if (st.isSymbolicLink() || !st.isFile()) return bad("The file must be a regular file, not a link or a folder.");
      if (st.size > 60_000_000) return bad("The file is over 60 MB.");
      const bytes = new Uint8Array(readFileSync(path));
      begin = () => api.igs.startUpload(basename(path), bytes);
    }
    const r = api.beginIg(begin);
    return "error" in r ? bad(r.error) : ok(`Started IG ${r.id}. Poll get_ig with this id until its state is "choose" (it can take a minute), then call prepare_ig.`);
  });

  s.registerTool("get_ig", {
    description: "Shows an IG job: state (working, choose, ready, failed), the current step, the error if any, the profiles that can be chosen, and the IG's folder on disk. A \"ready\" IG is a scenario in list_igs.",
    inputSchema: { id: z.string().describe("The id from load_ig or list_igs") },
  }, async ({ id }) => {
    const r = api.igs.readIg(id);
    if (!r) return bad(`No IG "${id}". list_igs shows the ids.`);
    return ok(j({
      id: r.id, title: r.title, state: r.status, step: r.step, error: r.error, folder: join(config.igsDir, r.id),
      profiles: r.profiles.map((p) => ({ url: p.url, type: p.type, name: p.name, description: p.description, needs: p.needs })),
      chosen: r.chosen, population: r.population,
      next: r.status === "choose" ? "Call prepare_ig (it can reuse the chosen profiles and population above)." : r.status === "ready" ? `Use scenario "${r.id}".` : undefined,
    }));
  });

  s.registerTool("prepare_ig", {
    description: "Turns a loaded IG into a scenario: you choose its profiles and describe the patients, and the app makes the patient record schema and the IG guide. NOTE: this step uses the app's own Claude (the user's Claude subscription or API key), unlike everything else here, and it loads the IG into the user's validator and Aidbox. Limits: at most 8 profiles, exactly one of them a Patient profile, the description at most 2,000 characters. Omitted arguments default to what the IG record already has. An IG that is already ready is refused unless redo is true, because preparing it again makes its saved generators stale.",
    inputSchema: { id: z.string(), profiles: z.array(z.string()).optional().describe("Profile URLs from get_ig"), population: z.string().optional().describe("The patients to make, in plain words, with any proportions"), redo: z.boolean().default(false).describe("Allow preparing an IG that is already ready") },
  }, async ({ id, profiles, population, redo }) => {
    const r = api.igs.readIg(id);
    if (!r) return bad(`No IG "${id}".`);
    if (r.status === "ready" && !redo) return bad(`IG ${id} is already prepared. Preparing it again writes a new patient plan and makes every generator saved for it stale. If that is what you want, call prepare_ig again with redo: true.`);
    const b = api.beginIg(() => api.igs.startPrepare(id, profiles ?? r.chosen, population ?? r.population));
    return "error" in b ? bad(b.error) : ok(`Preparing IG ${id}. Poll get_ig until its state is "ready" (this uses the app's own Claude and takes a few minutes).`);
  });

  s.registerTool("get_authoring_guide", {
    description: "Writes the guide for writing generators for a scenario to a file and returns its path with a short summary. The file has the patient description, the IG guide, the record schema, the palette of codes, and the contract of both functions: patient(ctx) invents one patient record, build(sketch, ctx) turns a record into a FHIR transaction Bundle. Read the file once; then use get_generator to start from working code.",
    inputSchema: { scenario: z.string() },
  }, async ({ scenario }) => {
    const sc = await scenarioOf(api, scenario);
    if (typeof sc === "string") return bad(sc);
    // The two prompts are the ones the app's own Claude gets. Each long part is written once and the repeats point back to it.
    const schema = JSON.stringify(sketchSchemaText(sc)), palette = JSON.stringify(sc.palette);
    const once = (t: string) => t.split(schema).join("(the record schema above)").split(palette).join("(the palette above)").split(sc.text).join("(the patient description above)").split(sc.systemPrompt).join("(the IG guide above)");
    const pop = once(await askText("population-user.md", sc)), build = once(await builderPrompt(sc));
    const doc = [
      `# Writing generators for ${sc.config.title}`,
      "You write two functions, each as a JavaScript module. They must not use the network, the environment or files; the app calls no LLM.",
      `## Patient description\n${sc.text}`, `## IG guide\n${sc.systemPrompt}`,
      `## Record schema (JSON Schema, one patient)\n${JSON.stringify(sketchSchemaText(sc), null, 1)}`,
      `## Palette (the only codes you may use)\n${JSON.stringify(sc.palette, null, 1)}`,
      `## Function 1: patient(ctx)\n${pop}`, `## Function 2: build(sketch, ctx)\n${build}`,
    ].join("\n\n");
    const dir = join(config.generatorsDir, sc.config.name.replace(/[^A-Za-z0-9_-]/g, "_"));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "guide.md");
    writeFileSync(path, doc);
    const props = Object.keys((sketchSchemaText(sc) as any).properties ?? {});
    return ok(j({
      guide: path, bytes: doc.length,
      functions: { population: "export function patient(ctx) -> one record; export const facts = [{label, target, of(record)}]", builder: "export function build(sketch, ctx) -> Bundle (ctx.palette, ctx.uuid(), ctx.pick(list, salt))" },
      recordFields: props, paletteKeys: sc.palette.map((p) => p.key),
      next: 'Read the file, or start from get_generator (name "default") with include_code, then save_generator.',
    }));
  });

  s.registerTool("get_generator", {
    description: "Returns a saved generator: its description, versions, trial results, and the paths of its two code files (patient and builder). With include_code the code itself comes back too, uncut, as one text block per function. Name \"default\" is the pair the app saved; it can be run and copied but not changed.",
    inputSchema: { scenario: z.string(), name: z.string().default("default"), version: z.number().int().optional(), include_code: z.boolean().default(false) },
  }, async ({ scenario, name, version, include_code }) => {
    const sc = await scenarioOf(api, scenario);
    if (typeof sc === "string") return bad(sc);
    let g; try { g = readGenerator(scenario, name, version); } catch (e) { return bad(msg(e)); }
    if (typeof g === "string") return bad(g);
    const head = j({ scenario, name: g.name, version: g.version, versions: name === "default" ? [1] : versionsOf(scenario, name), description: g.description, savedAt: g.savedAt, trial: g.trial, files: g.files });
    const warn = stale(g, await isStale(g, sc));
    const content = [{ type: "text" as const, text: head + warn }];
    if (include_code) content.push({ type: "text", text: `--- population.mjs ---\n${g.population}` }, { type: "text", text: `--- builder.mjs ---\n${g.builder}` });
    return { content };
  });

  const fn = z.enum(["population", "builder"]);
  s.registerTool("save_generator", {
    description: "Saves a generator (the patient function and the builder function) as a new version under a name. Give both functions in full, or start from a saved version with from and change it with edits (each edit names the function and replaces old_text, which must occur exactly once, with new_text). Before saving it checks the code without the validator: the patient function must draw 2,000 patients that fit the schema, its own `facts` (each with a target proportion) must match what it draws within 5 points, and `facts` must not be empty when your description has a % or \"half\"; the builder must build 3 complete Bundles. The description itself is not read: keep `facts` in step with it.  If anything is wrong nothing is saved and the problems are listed. A version is never overwritten; \"default\" can't be a name.",
    inputSchema: {
      scenario: z.string(), name: z.string().describe("Lowercase letters, digits and dashes"),
      description: z.string().describe("The patients this makes, in plain words. Only used to decide whether `facts` can be empty: put every proportion you state here into the code's `facts`"),
      population: z.string().optional(), builder: z.string().optional(),
      from: z.object({ name: z.string(), version: z.number().int().optional() }).optional(),
      edits: z.array(z.object({ function: fn, old_text: z.string(), new_text: z.string() })).optional(),
    },
  }, async ({ scenario, name, description, population, builder, from, edits }) => {
    const sc = await scenarioOf(api, scenario);
    if (typeof sc === "string") return bad(sc);
    if (!NAME.test(name) || name === "default") return bad('The name must be lowercase letters, digits and dashes (at most 41 characters), and not "default".');
    if (!description.trim()) return bad("Give a description of the patients.");
    try {
      if (from) {
        const base = readGenerator(scenario, from.name, from.version);
        if (typeof base === "string") return bad(base);
        population ??= base.population; builder ??= base.builder;
      }
      for (const [i, e] of (edits ?? []).entries()) {
        if (e.function === "population") population = applyEdit(population ?? "", e, `edit ${i + 1} (population)`);
        else builder = applyEdit(builder ?? "", e, `edit ${i + 1} (builder)`);
      }
    } catch (e) { return bad(`Nothing saved. ${msg(e)}`); }
    if (!population || !builder) return bad("Give both functions in full, or use from (and edits) to start from a saved one.");
    const deps = await api.deps();
    // One patient first, with a short limit, so code that hangs is reported in seconds instead of minutes.
    try { await deps.runPopulation(population, sc, 1, 1, 10_000); }
    catch (e) { return bad(`Nothing saved. The patient function can't draw even one patient: ${msg(e)}`); }
    const problems = await deps.checkPopulation(population, { ...sc, text: description });
    if (problems.length) return bad(`Nothing saved. Problems in the patient function:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    // The builder on three patients, without the validator: it must build, normalize and be complete.
    const trial = await deps.runPopulation(population, sc, 3, 20261218, 10_000);
    const built = await deps.runBuilder(builder, sc.palette, trial.sketches, 10_000);
    const found = new Set<string>();
    for (const sk of trial.sketches) {
      const r = built[sk.id]!;
      if ("error" in r) { found.add(r.error); continue; }
      try {
        const n = deps.normalize(r.bundle, sc.config).bundle;
        for (const i of deps.checkCompleteness(sc, sk, n)) found.add(i.message);
      } catch (e) { found.add(`normalizing the Bundle failed: ${msg(e)}`); }
    }
    if (found.size) return bad(`Nothing saved. Problems in the builder (3 trial patients):\n${[...found].slice(0, 10).map((p) => `- ${p}`).join("\n")}`);
    // Proportions from 3 patients would show a correct 30% as 33%, so the figures come from a bigger draw.
    const big = await deps.runPopulation(population, sc, 2000, 20261218);
    const saved = await writeGenerator(sc, name, { description, population, builder, trial: { problems: [], factsFromPatients: 2000, facts: big.facts } });
    return ok(j({ saved: `${name} version ${saved.version}`, files: saved.files, factsFromPatients: 2000, facts: big.facts, problems: [], next: `run_generator with scenario "${scenario}", name "${name}", version ${saved.version}.` }));
  });

  /** What a run is so far, in a form an agent can act on. */
  function describeRun(runId: string): string | undefined {
    const dir = join(api.runsDir, runId);
    if (!isSafeRunId(runId) || !existsSync(dir)) return undefined;
    let sum: Json = {};
    try { sum = readJson(join(dir, "summary.json")); } catch { /* still starting */ }
    const plan: { id: string }[] = existsSync(join(dir, "plan.json")) ? readJson(join(dir, "plan.json")) : [];
    let events: Json[] = [];
    try { events = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none yet */ }
    const groups = new Map<string, { patients: string[]; where: string; message: string }>();
    const checked = new Set<string>(), withErrors = new Set<string>();
    for (const { id } of plan) {
      const f = join(dir, id, "round0.issues.json");
      if (!existsSync(f)) continue;
      checked.add(id);
      for (const i of readJson(f) as Json[]) {
        if (i.severity !== "error" && i.severity !== "fatal") continue;
        withErrors.add(id);
        const where = String(i.expression).replace(/\[\d+\]/g, "[*]");
        // Different exceptions of the builder share one place, so the message is part of the key (as in groupErrors).
        const key = `${i.messageId}|${where}|${i.messageId === "LOCAL_builder" ? i.message : ""}`;
        const g = groups.get(key) ?? { patients: [], where, message: String(i.message).slice(0, 500) };
        if (!g.patients.includes(id)) g.patients.push(id);
        groups.set(key, g);
      }
    }
    const errors = [...groups.values()].sort((a, b) => b.patients.length - a.patients.length);
    // Patients that failed with no validation error: Aidbox refused them, or the validator or the code threw for them.
    const others = new Map<string, { patients: string[]; stage: string; reason: string }>();
    for (const e of events) {
      if (e.type !== "patient_done" || e.status !== "failed" || withErrors.has(e.patientId)) continue;
      const key = `${e.stage}|${e.reason}`;
      const g = others.get(key) ?? { patients: [], stage: String(e.stage), reason: String(e.reason).slice(0, 500) };
      g.patients.push(e.patientId);
      others.set(key, g);
    }
    const sample = plan.find((p) => !withErrors.has(p.id)) ?? plan[0];
    const exp = join(dir, "export");
    const status = sum.status ?? "running"; // the summary is written when the first patient finishes
    return j({
      run: runId, status, ...(sum.failReason ? { failReason: sum.failReason } : {}),
      patients: plan.length, withoutErrors: checked.size - withErrors.size, loaded: sum.loaded, failed: sum.failed, seed: sum.seed, seconds: sum.seconds,
      facts: events.find((e) => e.type === "facts")?.facts,
      errorGroups: errors.slice(0, 10).map((g) => ({ patients: g.patients.length, where: g.where, message: g.message, example: g.patients[0], exampleBundle: join(dir, g.patients[0]!, "round0.bundle.json") })),
      ...(errors.length > 10 ? { moreErrorGroups: errors.length - 10 } : {}),
      ...(others.size ? { otherFailures: [...others.values()].slice(0, 10).map((g) => ({ patients: g.patients.length, stage: g.stage, reason: g.reason, example: g.patients[0] })) } : {}),
      samplePatientRecord: sample ? plan.find((p) => p.id === sample.id) : undefined,
      files: {
        folder: dir, plan: join(dir, "plan.json"), ...(existsSync(exp) ? { bundlesOfPatientsWithoutErrors: join(exp, "patients"), resourcesNdjson: join(exp, "resources.ndjson") } : {}),
        note: "plan.json has one record per patient. resources.ndjson has one resource per line; its ids come from the bundles' uuids and are not Aidbox ids (those are in loaded.json, if the run loaded).",
      },
      ...(status === "running" ? { next: "Still running: call get_run again in a few seconds." } : {}),
    });
  }

  s.registerTool("run_generator", {
    description: "Runs a saved generator: draws n patients, builds their Bundles, validates them with the HL7 validator and returns the same as get_run (waits up to 45 seconds; if the run is longer it says so and you call get_run). Patients with errors are not repaired: fix your code and run again. Only one run or IG job at a time. load=true also writes the valid patients to the user's Aidbox: use it only when the user asks. The same seed with the same n and code gives the same patients.",
    inputSchema: {
      scenario: z.string(), name: z.string().default("default"), version: z.number().int().optional(),
      n: z.number().int().min(1).max(500).default(10), seed: z.number().int().min(0).max(4294967295).optional(),
      load: z.boolean().default(false).describe("Write valid patients to Aidbox"),
    },
  }, async ({ scenario, name, version, n, seed, load }) => {
    const sc = await scenarioOf(api, scenario);
    if (typeof sc === "string") return bad(sc);
    let g; try { g = readGenerator(scenario, name, version); } catch (e) { return bad(msg(e)); }
    if (typeof g === "string") return bad(g);
    const no = api.busy();
    if (no) return bad(`${no.error}${no.runId ? ` (run ${no.runId})` : ""} Try again in a little while.`);
    const deps = await api.deps();
    const warn = stale(g, await isStale(g, sc));
    const again = api.busy(); // the awaits above gave others a chance to start
    if (again) return bad(`${again.error} Try again in a little while.`);
    const run = api.beginRun({ scenario, n, mode: "agent", deps, generator: { name: g.name, version: g.version, population: g.population, builder: g.builder }, load, seed });
    await Promise.race([run.done.catch(() => {}), sleep(45_000)]);
    const text = describeRun(run.runId) ?? `Run ${run.runId} started.`;
    return ok(text + warn);
  });

  s.registerTool("get_run", {
    description: "Shows a run: status, counts, the proportions asked for and got, the validator's errors grouped by rule and place (each with an example patient and the path of its Bundle), a sample patient record, and the paths of the result files to analyze with your own tools. Works while the run is going.",
    inputSchema: { run_id: z.string() },
  }, async ({ run_id }) => {
    const t = describeRun(run_id);
    if (!t) return bad(`No run "${run_id}".${existsSync(api.runsDir) ? ` Recent: ${readdirSync(api.runsDir).filter(isSafeRunId).sort().reverse().slice(0, 5).join(", ")}` : ""}`);
    return ok(t);
  });

  return s;
}

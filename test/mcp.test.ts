import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../src/config.ts";
import { runBuilder } from "../src/builder.ts";
import { normalize } from "../src/normalize.ts";
import { checkPopulation, runPopulation } from "../src/population.ts";
import { checkCompleteness, listScenarios, loadScenario } from "../src/scenarios.ts";
import { createServer } from "../src/server.ts";
import { makeDeps } from "./fakes.ts";

const tmp = mkdtempSync(join(tmpdir(), "fbv-mcp-"));
const runsDir = join(tmp, "runs");
const generatorsDir = join(tmp, "generators");
const calls = { concurrent: 0, max: 0, loaded: [] as string[], log: [] as string[] };
let server: ReturnType<typeof createServer>;
let base: string;
let client: Client;
let refuse = false;
const realGeneratorsDir = config.generatorsDir;

// Real patient and builder code in the sandbox; only the validator, Aidbox and the LLM are fakes.
const POP = `
const G = ["Ann", "Bo", "Cy"], F = ["Lee", "Fox", "Ng"];
export function patient(ctx) {
  return { given: G[ctx.int(0, 2)] + ctx.int(1, 9999), family: F[ctx.int(0, 2)] + ctx.int(1, 9999), sex: ctx.pick(["male", "female"]),
    birthDate: ctx.dateBetween("1940-01-01", "2000-01-01"), city: "Springfield", state: "IL", conditions: [], labs: [], story: "A test patient." };
}
export const facts = [];
`;
const BUILD = `
export function build(sketch, ctx) {
  const p = ctx.uuid(), e = ctx.uuid();
  return { resourceType: "Bundle", type: "transaction", entry: [
    { fullUrl: "urn:uuid:" + p, resource: { resourceType: "Patient", name: [{ given: [sketch.given], family: sketch.family }], birthDate: sketch.birthDate }, request: { method: "POST", url: "Patient" } },
    { fullUrl: "urn:uuid:" + e, resource: { resourceType: "Encounter", status: "finished", subject: { reference: "urn:uuid:" + p } }, request: { method: "POST", url: "Encounter" } },
  ] };
}
`;
const BAD_BUILD = BUILD.replace("const p =", "if (sketch.sex === 'male') throw new Error('no men today');\n  const p =");

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content.map((c: any) => c.text).join("\n");
  return { error: !!r.isError, text, json: () => JSON.parse(r.content[0].text) };
};
const save = (name: string, extra: Record<string, unknown> = {}) =>
  call("save_generator", { scenario: "diabetes", name, description: "Adults, mixed sexes.", population: POP, builder: BUILD, ...extra });

beforeAll(async () => {
  config.generatorsDir = generatorsDir;
  const deps = {
    ...makeDeps({ calls, delay: 300 }),
    loadScenario, listScenarios, checkCompleteness, normalize, runBuilder, runPopulation, checkPopulation,
    async checkAidbox() { calls.log.push("checkAidbox"); },
  } as any;
  const fake = deps.loadBundle;
  deps.loadBundle = async (b: any) => refuse ? { ok: false, reason: "Aidbox said no", outcome: {} } : fake(b);
  server = createServer({ port: 0, runsDir, deps, connections: async () => [] });
  base = `http://127.0.0.1:${server.port}`;
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
});
afterAll(async () => { await client.close(); server.stop(true); config.generatorsDir = realGeneratorsDir; rmSync(tmp, { recursive: true, force: true }); });

describe("mcp", () => {
  test("lists the tools; the endpoint is POST-only and refuses foreign origins", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["get_authoring_guide", "get_generator", "get_ig", "get_run", "list_igs", "load_ig", "prepare_ig", "run_generator", "save_generator"]);
    expect((await fetch(base + "/mcp")).status).toBe(405);
    expect((await fetch(base + "/mcp", { method: "POST", headers: { origin: "http://evil.example", "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await call("list_igs")).json().scenarios.map((s: any) => s.scenario)).toContain("diabetes");
  });

  test("the page's own address works for an agent too, and still serves the page to a browser", async () => {
    const c = new Client({ name: "root", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(base + "/")));
    expect((await c.listTools()).tools).toHaveLength(9);
    await c.close();
    expect((await fetch(base + "/", { headers: { accept: "text/event-stream" } })).status).toBe(405);
    expect((await fetch(base + "/", { method: "POST", headers: { origin: "http://evil.example", "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    for (const accept of ["text/html,*/*", "*/*", "text/html, text/event-stream"]) {
      const page = await fetch(base + "/", { headers: { accept } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Connect your agent");
    }
    const txt = await (await fetch(base + "/llms.txt")).text();
    expect(txt).toContain(`claude mcp add --transport http fake-but-valid ${base}/mcp`);
  });

  test("save_generator: refuses bad code and bad names, never overwrites, edits must match once", async () => {
    expect(await save("Bad Name")).toMatchObject({ error: true });
    expect(await save("../x")).toMatchObject({ error: true });
    expect(await save("default")).toMatchObject({ error: true });
    const broken = await save("broken", { builder: "export function build() { return 1; }" });
    expect(broken.error).toBe(true);
    expect(broken.text).toContain("Nothing saved");
    expect(existsSync(join(generatorsDir, "diabetes", "named", "broken"))).toBe(false);

    const v1 = await save("mine");
    expect(v1.error).toBe(false);
    expect(v1.json().saved).toBe("mine version 1");
    expect((await save("mine")).json().saved).toBe("mine version 2");
    expect(readdirSync(join(generatorsDir, "diabetes", "named", "mine")).sort()).toEqual(
      ["v1.builder.mjs", "v1.json", "v1.population.mjs", "v2.builder.mjs", "v2.json", "v2.population.mjs"]);

    const e = (old: string) => ({ from: { name: "mine", version: 1 }, population: undefined, builder: undefined, edits: [{ function: "builder", old_text: old, new_text: "X" }] });
    expect((await save("edited", e("not in the code"))).text).toContain("was not found");
    expect((await save("edited", e("uuid()"))).text).toContain("more than once");
    const good = await save("edited", { ...e("sketch.birthDate }"), edits: [{ function: "builder", old_text: "sketch.birthDate }", new_text: "sketch.birthDate, gender: sketch.sex }" }] });
    expect(good.json().saved).toBe("edited version 1");
    expect(readFileSync(join(generatorsDir, "diabetes", "named", "edited", "v1.builder.mjs"), "utf8")).toContain("gender: sketch.sex");
    // the first version is untouched
    expect(readFileSync(join(generatorsDir, "diabetes", "named", "mine", "v1.builder.mjs"), "utf8")).not.toContain("gender");

    const g = await call("get_generator", { scenario: "diabetes", name: "mine", include_code: true });
    expect(g.text).toContain("--- builder.mjs ---");
    expect((await call("get_generator", { scenario: "diabetes", name: "nope" })).error).toBe(true);
  });

  test("run_generator: no LLM, no Aidbox, files for the agent, same seed same patients", async () => {
    calls.loaded.length = 0; calls.log.length = 0;
    const r = await call("run_generator", { scenario: "diabetes", name: "mine", version: 1, n: 4, seed: 7 });
    expect(r.error).toBe(false);
    const run = r.json();
    expect(run).toMatchObject({ status: "done", patients: 4, withoutErrors: 4, loaded: 0, failed: 0, seed: 7 });
    expect(run).not.toHaveProperty("valid");
    expect(calls.loaded).toEqual([]);
    expect(calls.log).not.toContain("checkAidbox");
    const dir = join(runsDir, run.run);
    expect(existsSync(join(dir, "usage.jsonl"))).toBe(false);
    const sum = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(sum).toMatchObject({ mode: "agent", backend: "agent", valid: 4, loaded: 0 });
    const events = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ type: "run_started", mode: "agent", backend: "agent", load: false, generator: { name: "mine", version: 1 } });
    expect(events.filter((e) => e.type === "patient_done").every((e) => e.status === "valid")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "run_done", valid: 4, loaded: 0 });
    expect(events.find((e) => e.type === "builder")).toMatchObject({ status: "ready", reused: true });

    // the exported references resolve
    const lines = readFileSync(join(dir, "export", "resources.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(8);
    const ids = new Set(lines.map((l) => `${l.resourceType}/${l.id}`));
    const encounters = lines.filter((l) => l.resourceType === "Encounter");
    expect(encounters).toHaveLength(4);
    for (const e of encounters) expect(ids.has(e.subject.reference)).toBe(true);
    expect(readdirSync(join(dir, "export", "patients"))).toHaveLength(4);

    const again = (await call("run_generator", { scenario: "diabetes", name: "mine", version: 1, n: 4, seed: 7 })).json();
    expect(readFileSync(join(runsDir, again.run, "plan.json"), "utf8")).toBe(readFileSync(join(dir, "plan.json"), "utf8"));
    expect((await call("get_run", { run_id: run.run })).json().run).toBe(run.run);
  });

  test("load=true checks Aidbox and loads the valid patients", async () => {
    calls.loaded.length = 0; calls.log.length = 0;
    const run = (await call("run_generator", { scenario: "diabetes", name: "mine", version: 1, n: 3, seed: 1, load: true })).json();
    expect(run).toMatchObject({ status: "done", loaded: 3, withoutErrors: 3, failed: 0 });
    expect(run.otherFailures).toBeUndefined();
    expect(calls.loaded).toHaveLength(3);
    expect(calls.log).toContain("checkAidbox");
    expect(existsSync(join(runsDir, run.run, "loaded.json"))).toBe(true);
  });

  test("builder errors come back in one group per message; other failures are listed with their reason", async () => {
    // The 3-patient trial (p01-p03) passes; every later patient throws, with two different messages.
    const throwing = BUILD.replace("const p =", "if (sketch.id > 'p03') throw new Error('bad ' + (Number(sketch.id.slice(1)) % 2 ? 'odd' : 'even'));\n  const p =");
    expect((await save("grumpy", { builder: throwing })).error).toBe(false);
    const run = (await call("run_generator", { scenario: "diabetes", name: "grumpy", n: 12, seed: 3 })).json();
    expect(run).toMatchObject({ failed: 9, withoutErrors: 3 });
    expect(run.errorGroups.map((g: any) => g.message).sort()).toEqual([expect.stringContaining("bad even"), expect.stringContaining("bad odd")]);
    expect(existsSync(run.errorGroups[0].exampleBundle)).toBe(true);
    expect(run.otherFailures).toBeUndefined();

    // Aidbox refuses: no validation error, so the reason must come from the events
    refuse = true;
    const r = (await call("run_generator", { scenario: "diabetes", name: "mine", version: 1, n: 3, seed: 1, load: true })).json();
    refuse = false;
    expect(r).toMatchObject({ failed: 3, withoutErrors: 3, otherFailures: [{ patients: 3, stage: "load", reason: "Aidbox said no" }] });
    expect(r.errorGroups).toEqual([]);
  });

  test("default has one version; a run in progress says it is running", async () => {
    expect(await call("get_generator", { scenario: "diabetes", name: "default", version: 2 })).toMatchObject({ error: true });
    expect(await call("run_generator", { scenario: "diabetes", name: "default", version: 2 })).toMatchObject({ error: true });
    const started = await fetch(base + "/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "diabetes", n: 1 }) });
    const { runId } = (await started.json()) as any;
    const mid = (await call("get_run", { run_id: runId })).json();
    expect(mid.status).toBe("running");
    expect(mid.next).toContain("Still running");
    for (let i = 0; i < 100 && (await (await fetch(base + "/api/runs")).json() as any).active; i++) await Bun.sleep(100);
  });

  test("ids are checked, and a busy validator gives a clear message", async () => {
    expect((await call("get_run", { run_id: "../../etc" })).error).toBe(true);
    expect((await call("run_generator", { scenario: "nope" })).error).toBe(true);
    expect((await call("run_generator", { scenario: "diabetes", name: "../x" })).error).toBe(true);
    const started = await fetch(base + "/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "diabetes", n: 1 }) });
    expect(started.status).toBe(201);
    const busy = await call("run_generator", { scenario: "diabetes", name: "mine" });
    expect(busy).toMatchObject({ error: true });
    expect(busy.text).toContain("A run is active");
    for (let i = 0; i < 100 && (await (await fetch(base + "/api/runs")).json() as any).active; i++) await Bun.sleep(100);
  });

  test("the guide goes to a file and the default generator can't be written", async () => {
    const g = (await call("get_authoring_guide", { scenario: "diabetes" })).json();
    expect(readFileSync(g.guide, "utf8")).toContain("export function patient(ctx)");
    expect(g.guide.startsWith(generatorsDir)).toBe(true);
    // the proportions saved with a version come from 2,000 patients
    expect(JSON.parse(readFileSync(join(generatorsDir, "diabetes", "named", "mine", "v1.json"), "utf8")).trial.factsFromPatients).toBe(2000);
    expect(g.paletteKeys.length).toBeGreaterThan(3);
    expect((await call("get_generator", { scenario: "diabetes" })).error).toBe(true); // no default in the temp folder: says so
  });
});

describe("mcp: IG tools with fake IG jobs", () => {
  test("load_ig -> get_ig -> prepare_ig -> list_igs, and a ready IG is not prepared twice by accident", async () => {
    const rec: any = { id: "my-ig", title: "My IG", status: "working", step: "Unpacking", profiles: [{ url: "http://x/p", type: "Patient", name: "P", description: "", needs: [] }], chosen: ["http://x/p"], population: "N adults" };
    let finish = () => {};
    const prepared: unknown[][] = [];
    const job = (to: string) => ({ record: rec, done: new Promise<any>((r) => { finish = () => { rec.status = to; rec.step = ""; r(rec); }; }) });
    const srv = createServer({ port: 0, runsDir, deps: makeDeps(), connections: async () => [],
      igs: { listIgs: () => [rec], readIg: (id) => (id === rec.id ? rec : undefined), startLoad: () => job("choose"), startCreate: () => job("choose"), startUpload: () => job("choose"),
        startPrepare: (...a: unknown[]) => { prepared.push(a); rec.status = "working"; return job("ready"); } } });
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`)));
    const run = async (name: string, args: Record<string, unknown> = {}) => { const r: any = await c.callTool({ name, arguments: args }); return { error: !!r.isError, text: r.content[0].text as string }; };
    try {
      expect((await run("load_ig", {})).error).toBe(true); // neither package nor file
      expect((await run("load_ig", { file: "/no/such/file.tgz" })).error).toBe(true);
      const big = join(tmp, "big.tgz"); writeFileSync(big, ""); truncateSync(big, 61_000_000);
      expect((await run("load_ig", { file: big })).text).toContain("60 MB");
      const loaded = await run("load_ig", { package: "hl7.fhir.us.mcode" });
      expect(loaded.text).toContain("my-ig");
      expect((await run("load_ig", { package: "hl7.fhir.uv.ips" })).text).toContain("An IG is being prepared"); // one job at a time
      expect(JSON.parse((await run("get_ig", { id: "my-ig" })).text).state).toBe("working");
      expect((await run("list_igs")).text).toContain("igsBeingSetUp");
      finish(); await Bun.sleep(5);
      const choose = JSON.parse((await run("get_ig", { id: "my-ig" })).text);
      expect(choose).toMatchObject({ state: "choose", chosen: ["http://x/p"] });
      expect((await run("prepare_ig", { id: "my-ig" })).error).toBe(false);
      expect(prepared).toEqual([["my-ig", ["http://x/p"], "N adults"]]); // defaults from the record
      finish(); await Bun.sleep(5);
      expect(JSON.parse((await run("list_igs")).text).igsBeingSetUp).toEqual([]);
      const again = await run("prepare_ig", { id: "my-ig" });
      expect(again.error).toBe(true);
      expect(again.text).toContain("redo: true");
      expect((await run("prepare_ig", { id: "my-ig", redo: true })).error).toBe(false);
      expect(prepared).toHaveLength(2);
      finish(); await Bun.sleep(5);
    } finally { await c.close(); srv.stop(true); }
  });
});

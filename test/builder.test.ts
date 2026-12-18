import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { extractCode, groupErrors, runBuilder } from "../src/builder.ts";
import { startRun } from "../src/pipeline.ts";
import { planPatientsParallel } from "../src/planner.ts";
import { loadScenario } from "../src/scenarios.ts";
import { makeDeps } from "./fakes.ts";

const sketch = (id: string): any => ({ id, given: "A", family: id, birthDate: "1970-01-01" });
const palette: any = [{ key: "k", kind: "lab", system: "s", code: "c", display: "d" }];
const one = async (body: string) => (await runBuilder(`export function build(sketch, ctx) { ${body} }`, palette, [sketch("p01")])).p01 as any;

test("runs the module for every patient; one that throws doesn't spoil the rest", async () => {
  const r: any = await runBuilder(`export function build(s, ctx) {
    console.log("noise");
    if (s.id === "p02") throw new Error("no such key");
    return { entry: [{ fullUrl: "urn:uuid:" + ctx.uuid(), street: ctx.pick(["a", "b"], "street"), code: ctx.palette.k.code }] };
  }`, palette, [sketch("p01"), sketch("p02"), sketch("p03")]);
  expect(r.p01.bundle.entry[0].code).toBe("c");
  expect(r.p02.error).toContain("no such key");
  expect(r.p03.bundle.entry[0].fullUrl).not.toBe(r.p01.bundle.entry[0].fullUrl);
});

test("a module that doesn't parse gives every patient an error", async () => {
  const r: any = await runBuilder("export function build( {", palette, [sketch("p01"), sketch("p02")]);
  expect(r.p01.error).toContain("doesn't load");
  expect(r.p02.error).toContain("doesn't load");
});

test("the module gets no environment", async () => {
  const r = await one("return { entry: [], env: Object.keys(process.env).filter((k) => /ANTHROPIC|CLAUDE|AIDBOX|HOME|PATH/.test(k)) };");
  expect(r.bundle.env).toEqual([]);
});

test.if(process.platform === "darwin")("the sandbox blocks home files, writes, the network and other programs", async () => {
  const target = join(tmpdir(), "fbv-escape-" + crypto.randomUUID());
  const attempt = (code: string) => runBuilder(`import fs from "node:fs"; import cp from "node:child_process"; import net from "node:net";
    let r = "blocked"; try { r = await (async () => { ${code} })(); } catch {}
    export function build() { return { entry: [], r }; }`, palette, [sketch("p01")]).then((x: any) => x.p01.bundle.r);
  expect(await attempt(`fs.readFileSync("/etc/hosts"); return "read";`)).toBe("read"); // control: the attempt itself works
  expect(await attempt(`fs.readdirSync(${JSON.stringify(homedir())}); return "read";`)).toBe("blocked");
  expect(await attempt(`fs.readFileSync(${JSON.stringify(join(import.meta.dir, "fakes.ts"))}); return "read";`)).toBe("blocked");
  expect(await attempt(`fs.writeFileSync(${JSON.stringify(target)}, "x"); return "wrote";`)).toBe("blocked");
  expect(existsSync(target)).toBe(false);
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  expect(await attempt(`await new Promise((ok, no) => { const s = net.connect(${listener.port}, "127.0.0.1", ok); s.on("error", no); }); return "connected";`)).toBe("blocked");
  listener.stop(true);
  expect(await attempt(`const p = cp.spawnSync(process.execPath, ["--version"]); if (p.error || p.status !== 0) throw 1; return "ran";`)).toBe("blocked");
  expect(await attempt(`const p = cp.spawnSync("/bin/echo", ["hi"]); if (p.error || p.status !== 0) throw 1; return "ran";`)).toBe("blocked");
});

test("extractCode takes the module out of a fence and rejects prose", () => {
  expect(extractCode("Here:\n```js\nexport function build(s) {}\n```\nDone")).toBe("export function build(s) {}\n");
  expect(() => extractCode("I can't do that")).toThrow("no exported build");
});

test("groupErrors merges one mistake across patients and entries", () => {
  const issue = (n: number): any => ({ severity: "error", messageId: "m", message: "bad", expression: `Bundle.entry[${n}].x` });
  const out = groupErrors([{ sketch: sketch("p01"), issues: [issue(1), issue(2)] }, { sketch: sketch("p02"), issues: [issue(3)] }]);
  expect(out).toEqual(["- 2 patient(s), Bundle.entry[*].x: bad"]);
});

const run = async (o: any, n = 4) => {
  const events: any[] = [];
  const r = startRun({ scenario: "diabetes", n, mode: "code", deps: makeDeps(o), onEvent: (e) => events.push(e), runsDir: mkdtempSync(join(tmpdir(), "fbv-")) });
  const s = await r.done.catch((e) => e);
  return { s, events, dir: r.dir };
};

test("code mode: one fix to the function clears every patient; passing patients aren't rebuilt", async () => {
  const { s, events, dir } = await run({ rawErrs: (id: string) => (id === "p01" ? 0 : 2) });
  expect([s.loaded, s.failed, s.latest.errors]).toEqual([4, 0, 0]);
  expect(s.stages.raw.errors).toBe(6);
  expect(events.filter((e) => e.type === "round" && e.round === 1).map((e) => e.patientId).sort()).toEqual(["p02", "p03", "p04"]);
  expect(existsSync(join(dir, "builder.v1.mjs"))).toBe(true);
});

test("code mode: patients still failing after the last fix aren't loaded", async () => {
  const calls: any = { concurrent: 0, max: 0, loaded: [], log: [] };
  const { s } = await run({ rawErrs: () => 2, repairErrs: (id: string) => (id === "p02" ? 1 : 0), calls });
  expect([s.loaded, s.failed, s.latest.errors]).toEqual([3, 1, 1]);
  expect(calls.loaded).not.toContain("p02");
});

test("code mode: a failed fix fails the remaining patients with the reason", async () => {
  const { s, events } = await run({ repairThrows: () => true });
  expect([s.loaded, s.failed]).toEqual([0, 4]);
  expect(events.find((e) => e.type === "patient_done").reason).toContain("repair exploded");
});

test("code mode: validator down aborts the run", async () => {
  let n = 0;
  const { s, events } = await run({ validatorDown: () => ++n > 2 });
  expect(String(s)).toContain("Validator became unreachable");
  expect(events.at(-1).type).toBe("run_failed");
});

test("parallel planning gives unique ids, and a failed batch doesn't lose the others", async () => {
  const s = await loadScenario("chile");
  const person = { id: "x", given: "A", family: "B", prefix: "Sr.", sexoBiologicoCode: "1", identidadGeneroCode: "1", birthDate: "1970-01-01", run: "1-9", phone: "1", city: "C" };
  const backend = (failFrom?: number): any => ({ name: "claude-code", complete: async (r: any) => {
    const [, from, to] = r.user.match(/patients (\d+) to (\d+) of/);
    if (Number(from) === failFrom) throw new Error("usage limit");
    return { text: "", json: { patients: Array(Number(to) - Number(from) + 1).fill(person) }, stopReason: "tool_use", usage: {} };
  } });
  const ids: string[] = [];
  for await (const c of planPatientsParallel(backend(), s, 12)) ids.push(...c.map((x) => x.id));
  expect(ids.sort()).toEqual(Array.from({ length: 12 }, (_, i) => `p${String(i + 1).padStart(2, "0")}`));
  const some: string[] = [];
  await expect((async () => { for await (const c of planPatientsParallel(backend(6), s, 12)) some.push(...c.map((x) => x.id)); })()).rejects.toThrow("usage limit");
  expect(some).toHaveLength(7);
});

test("code mode: a generator that can't be written fails the run without waiting for planning", async () => {
  const deps = makeDeps({ chunks: [1, 1], planDelay: 400 });
  deps.writeBuilder = async () => { throw new Error("no code"); };
  const t = Date.now();
  let failedAt = 0;
  const r = startRun({ scenario: "diabetes", n: 2, mode: "code", deps, runsDir: mkdtempSync(join(tmpdir(), "fbv-")), onEvent: (e) => { if (e.type === "run_failed") failedAt = Date.now() - t; } });
  await expect(r.done).rejects.toThrow("Writing the generator failed: no code");
  expect(failedAt).toBeLessThan(300);
});

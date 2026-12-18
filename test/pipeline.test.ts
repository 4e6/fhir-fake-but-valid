import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRun } from "../src/pipeline.ts";
import { readEvents } from "../src/events.ts";
import { makeDeps, type FakeOpts } from "./fakes.ts";

const tmp = mkdtempSync(join(tmpdir(), "fbv-pipe-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function run(o: FakeOpts, n = 2, k?: number) {
  const r = startRun({ scenario: "diabetes", n, k, deps: makeDeps(o), runsDir: tmp });
  const summary = await r.done;
  return { ...r, summary, events: r.log.history };
}
const done = (events: any[], id: string) => events.find((e) => e.type === "patient_done" && e.patientId === id);
const json = (dir: string, f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));

describe("pipeline", () => {
  test("errors fall to zero, then the patient is loaded", async () => {
    const r = await run({ rawErrs: () => 3, repairErrs: (_i, k) => (k === 1 ? 1 : 0) }, 2);
    const d = done(r.events, "p01");
    expect(d).toMatchObject({ status: "loaded", rounds: 2, link: "http://aidbox/p/p01" });
    const rounds = r.events.filter((e: any) => e.type === "round" && e.patientId === "p01").map((e: any) => e.errors);
    expect(rounds).toEqual([3, 1, 0]);
    expect(r.events.find((e: any) => e.type === "raw")).toMatchObject({ errors: 3 });
    expect(r.summary).toMatchObject({ planned: 2, loaded: 2, failed: 0, finished: true, status: "done" });
    expect(r.summary.latest.errors).toBe(0);
    expect(r.events.at(-1)!.type).toBe("run_done");
    // files
    expect(json(r.dir, "loaded.json").map((x: any) => x.patientId)).toEqual(["p01", "p02"]);
    expect(existsSync(join(r.dir, "p01", "round2.bundle.json"))).toBe(true);
    expect(readFileSync(join(r.dir, "usage.jsonl"), "utf8").trim().split("\n").length).toBeGreaterThan(4);
    expect(readEvents(r.dir).length).toBe(r.events.length);
  });

  test("still failing after 3 repairs: failed, never loaded, errors still counted", async () => {
    const calls = { concurrent: 0, max: 0, loaded: [] as string[], log: [] };
    const r = startRun({ scenario: "diabetes", n: 1, deps: makeDeps({ rawErrs: () => 4, repairErrs: () => 2, calls }), runsDir: tmp });
    const s = await r.done;
    expect(done(r.log.history, "p01")).toMatchObject({ status: "failed", stage: "repair", rounds: 3 });
    expect(calls.loaded).toEqual([]);
    expect(s.failed).toBe(1);
    expect(s.latest.errors).toBe(2); // not 0
    expect(s.latest.distinctErrors).toBe(2);
  });

  test("a repair that throws uses a round and keeps the previous bundle", async () => {
    const r = await run({ rawErrs: () => 2, repairThrows: (_i, k) => k === 1, repairErrs: () => 0 }, 1);
    // Round 1 threw, repair attempt 2 succeeds.
    const d = done(r.events, "p01");
    expect(d.status).toBe("loaded");
    expect(d.rounds).toBe(2);
    expect(r.events.filter((e: any) => e.type === "round").length).toBe(2); // r0 and one successful repair
  });

  test("a repair that always throws fails the patient with the reason", async () => {
    const r = await run({ rawErrs: () => 2, repairThrows: () => true }, 1);
    const d = done(r.events, "p01");
    expect(d).toMatchObject({ status: "failed", stage: "repair", rounds: 3 });
    expect(d.reason).toContain("repair exploded");
    expect(r.summary.latest.errors).toBe(2);
  });

  test("LLM error fails that patient only", async () => {
    const r = await run({ generateThrows: (id) => id === "p01", rawErrs: () => 0 }, 2);
    expect(done(r.events, "p01")).toMatchObject({ status: "failed", stage: "generate" });
    expect(done(r.events, "p02")).toMatchObject({ status: "loaded", rounds: 0 });
    expect(r.summary.status).toBe("done");
  });

  test("validator down mid-run aborts: run_failed, patients not failed, done rejects", async () => {
    let calls = 0;
    const r = startRun({ scenario: "diabetes", n: 3, deps: makeDeps({ rawErrs: () => 1, validatorDown: () => ++calls > 1 }), runsDir: tmp });
    await expect(r.done).rejects.toThrow(/Validator/);
    const ev = r.log.history;
    expect(ev.filter((e) => e.type === "run_failed").length).toBe(1);
    expect(ev.some((e) => e.type === "patient_done" && e.status === "failed")).toBe(false);
    expect(ev.some((e) => e.type === "run_done")).toBe(false);
    expect(json(r.dir, "summary.json")).toMatchObject({ finished: true, status: "failed" });
  });

  test("validator down at preflight: no LLM call is made", async () => {
    const calls = { concurrent: 0, max: 0, loaded: [], log: [] as string[] };
    const deps = makeDeps({ validatorDown: () => true, calls });
    let llmCalls = 0;
    const orig = deps.generateBundle; deps.generateBundle = async (...a) => { llmCalls++; return orig(...a); };
    const r = startRun({ scenario: "diabetes", n: 2, deps, runsDir: tmp });
    await expect(r.done).rejects.toThrow(/not reachable/);
    expect(llmCalls).toBe(0);
  });

  test("preload refused fails the run with the reason", async () => {
    const deps = makeDeps();
    deps.preload = async () => { throw new Error("422 StructureDefinition rejected"); };
    const r = startRun({ scenario: "chile", n: 1, deps, runsDir: tmp });
    await expect(r.done).rejects.toThrow(/preload.*422/);
  });

  test("load refusal saves the outcome and fails with stage load", async () => {
    const r = await run({ rawErrs: () => 0, loadOk: () => false }, 1);
    expect(done(r.events, "p01")).toMatchObject({ status: "failed", stage: "load", reason: "Aidbox said no" });
    expect(json(r.dir, "p01/load-outcome.json").resourceType).toBe("OperationOutcome");
  });

  test("odd raw output: raw validation survives, normalizer failure fails the patient", async () => {
    const deps = makeDeps({ rawErrs: () => 0 });
    deps.validateBundle = async (b: any) => { if (b.odd) throw new Error("no resource"); return []; };
    deps.generateBundle = async () => ({ resourceType: "Bundle", type: "transaction", entry: [{}], odd: true }) as any;
    deps.normalize = () => { throw new Error("cannot normalize"); };
    const r = startRun({ scenario: "diabetes", n: 1, deps, runsDir: tmp });
    const s = await r.done;
    expect(r.log.history.find((e) => e.type === "raw")).toMatchObject({ errors: 1 });
    expect(done(r.log.history, "p01")).toMatchObject({ status: "failed", stage: "normalize" });
    expect(s.latest.errors).toBe(1);
  });

  test("counts are carried forward over the same patients", async () => {
    // p01 passes at r0, p02 needs one repair, p03 needs two.
    const r = await run({ rawErrs: (id) => (id === "p01" ? 0 : 5), repairErrs: (id, k) => (id === "p02" ? 0 : k === 1 ? 2 : 0) }, 3);
    const st = r.summary.stages;
    expect(st.raw.reached).toBe(3); expect(st.r0.reached).toBe(3);
    expect(st.r1.reached).toBe(2); expect(st.r2.reached).toBe(1); expect(st.r3.reached).toBe(0);
    expect(st.raw.carried.errors).toBe(10);
    expect(st.r1.errors).toBe(2); // only p03 has errors at r1
    expect(st.r1.carried).toMatchObject({ patients: 3, errors: 2 });
    expect(st.r2.carried).toMatchObject({ patients: 3, errors: 0 });
    expect(st.r3.carried.patients).toBe(3);
    expect(r.summary.repairsUsed).toEqual({ 0: 1, 1: 1, 2: 1 });
  });

  test("summary.json is refreshed per patient while running", async () => {
    const r = startRun({ scenario: "diabetes", n: 2, deps: makeDeps({ rawErrs: () => 0, delay: 30 }), runsDir: tmp });
    let sawPartial = false;
    r.log.subscribe((e) => {
      if (e.type === "patient_done" && !sawPartial) {
        const s = JSON.parse(readFileSync(join(r.dir, "summary.json"), "utf8"));
        sawPartial = s.finished === false && s.loaded + s.failed >= 1;
      }
    });
    await r.done;
    expect(sawPartial).toBe(true);
  });

  test("semaphore limits concurrent LLM calls to k", async () => {
    const calls = { concurrent: 0, max: 0, loaded: [] as string[], log: [] };
    const r = startRun({ scenario: "diabetes", n: 6, k: 2, deps: makeDeps({ calls, rawErrs: () => 2, delay: 15 }), runsDir: tmp });
    await r.done;
    expect(calls.max).toBe(2);
  });

  test("patients of the first chunk finish before the second chunk arrives", async () => {
    const r = await run({ chunks: [2, 2], rawErrs: () => 0, planDelay: 300 }, 4);
    const idx = (f: (e: any) => boolean) => r.events.findIndex(f);
    const secondPlan = idx((e) => e.type === "plan_ready" && e.patients[0].id === "p03");
    expect(secondPlan).toBeGreaterThan(0);
    expect(idx((e) => e.type === "patient_done" && e.patientId === "p01")).toBeLessThan(secondPlan);
    expect(r.summary.planned).toBe(4);
  });
});

test("runs started in the same second get separate run dirs", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const runsDir = mkdtempSync(join(tmpdir(), "fbv-"));
  const a = startRun({ scenario: "diabetes", n: 1, deps: makeDeps(), runsDir });
  const b = startRun({ scenario: "diabetes", n: 1, deps: makeDeps(), runsDir });
  expect(a.dir).not.toBe(b.dir);
  await Promise.all([a.done, b.done]);
});

test("a later planner failure lets patients already planned finish", async () => {
  const deps = makeDeps({ delay: 20 });
  const plan = deps.planPatients;
  deps.planPatients = async function* (b, s, n) { yield* plan(b, s, 3); throw new Error("usage limit"); };
  const events: any[] = [];
  const r = startRun({ scenario: "diabetes", n: 6, deps, onEvent: (e) => events.push(e), runsDir: "/tmp/fbv-test-" + crypto.randomUUID() });
  await expect(r.done).rejects.toThrow("3 of 6 patients: usage limit");
  expect(events.filter((e) => e.type === "patient_done" && e.status === "loaded")).toHaveLength(3);
  expect(events.at(-1).type).toBe("run_failed");
});

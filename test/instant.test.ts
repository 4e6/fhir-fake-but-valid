import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRun } from "../src/pipeline.ts";
import { isCohortMode, maxPatients } from "../src/types.ts";
import { makeDeps, type FakeOpts } from "./fakes.ts";

const tmp = mkdtempSync(join(tmpdir(), "fbv-instant-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function run(o: FakeOpts, n = 3) {
  const saves: { population: string; builder: string }[] = [];
  const calls = o.calls ?? { concurrent: 0, max: 0, loaded: [] as string[], log: [] as string[] };
  const r = startRun({ scenario: "diabetes", n, mode: "instant", deps: makeDeps({ saves, calls, ...o }), runsDir: tmp });
  const summary = await r.done.catch((e) => e as Error);
  return { ...r, summary, events: r.log.history, saves, calls };
}
const types = (events: any[]) => events.map((e) => e.type);

describe("instant mode", () => {
  test("without a saved pair Claude writes both, the cohort is checked, and the pair is saved", async () => {
    const r = await run({ rawErrs: () => 0 });
    expect(r.summary).toMatchObject({ loaded: 3, failed: 0, status: "done", mode: "instant" });
    expect((r.summary as any).seed).toBeGreaterThanOrEqual(0);
    expect(r.saves).toEqual([{ population: "pop0", builder: "v0" }]);
    expect(r.events.filter((e) => e.type === "builder").map((e: any) => [e.status, e.reused])).toEqual([["writing", undefined], ["ready", undefined]]);
    expect(r.events.find((e) => e.type === "facts")).toMatchObject({ reused: false, facts: [{ label: "Kidney disease", target: 0.3, actual: 0.3 }] });
    expect(types(r.events).indexOf("facts")).toBeLessThan(types(r.events).indexOf("plan_ready"));
    expect(r.calls.log.filter((l) => l.startsWith("runPopulation")).map((l) => l.split(" ")[1])).toEqual(["3", "50"]);
    expect(existsSync(join(r.dir, "population.mjs"))).toBe(true);
    // the check runs after the patients, before run_done
    expect(r.events.at(-1)!.type).toBe("run_done");
  });

  test("a saved pair makes no Claude call and isn't saved again", async () => {
    const r = await run({ rawErrs: () => 0, saved: { population: "pop0", builder: "v0" } });
    expect(r.summary).toMatchObject({ loaded: 3, failed: 0 });
    expect(r.calls.log.filter((l) => l.startsWith("runPopulation"))).toHaveLength(1);
    expect(existsSync(join(r.dir, "usage.jsonl"))).toBe(false);
    expect(r.saves).toEqual([]);
    expect(r.events.find((e) => e.type === "facts")).toMatchObject({ reused: true });
    expect(r.events.filter((e) => e.type === "builder").map((e: any) => [e.status, e.reused])).toEqual([["ready", true]]);
  });

  test("a saved builder that needed a repair is checked and saved again", async () => {
    const r = await run({ rawErrs: () => 3, repairErrs: () => 0, saved: { population: "pop0", builder: "v0" } });
    expect(r.summary).toMatchObject({ loaded: 3, failed: 0 });
    expect(r.saves).toEqual([{ population: "pop0", builder: "v1" }]);
    expect(r.events.filter((e) => e.type === "builder").map((e: any) => [e.round, e.status, e.reused])).toEqual([[0, "ready", true], [1, "repairing", undefined], [1, "ready", undefined]]);
  });

  test("a builder that fails on the 50 fresh patients is repaired once, and not saved if it still fails", async () => {
    // this run's 3 patients are fine, but p11 and later are not
    const r = await run({ rawErrs: (id) => (id > "p10" ? 2 : 0), repairErrs: () => 1 });
    expect(r.summary).toMatchObject({ loaded: 3, failed: 0 });
    expect(r.saves).toEqual([]);
    const told = r.events.slice(r.events.findIndex((e) => e.type === "note")).map((e: any) => [e.type, e.status]);
    expect(told).toEqual([["note", undefined], ["builder", "repairing"], ["builder", "ready"], ["note", undefined], ["run_done", undefined]]);
    expect(r.events.filter((e) => e.type === "note").at(-1)).toMatchObject({ text: expect.stringContaining("wasn't saved") });
    expect(existsSync(join(r.dir, "builder.v1.mjs"))).toBe(true);
    expect(r.calls.log).not.toContain("forgetGenerator"); // nothing was saved before
    expect(r.calls.log.filter((l) => l === "repairPopulation")).toEqual([]);
    expect(r.events.at(-1)!.type).toBe("run_done");
  });

  test("a pair whose patients Aidbox refuses isn't saved", async () => {
    const r = await run({ rawErrs: () => 0, loadOk: (id) => id !== "p02" });
    expect(r.summary).toMatchObject({ loaded: 2, failed: 1 });
    expect(r.saves).toEqual([]);
    expect(r.events.find((e) => e.type === "note")).toMatchObject({ text: expect.stringContaining("1 of 3 patients in this run failed") });
  });

  test("a saved pair that can't be fixed is dropped; one that Aidbox merely refuses is kept", async () => {
    const saved = { population: "pop0", builder: "v0" };
    const faulty = await run({ rawErrs: () => 3, repairErrs: (id) => (id > "p10" ? 1 : 0), saved });
    expect(faulty.summary).toMatchObject({ loaded: 3, failed: 0 });
    expect(faulty.saves).toEqual([]);
    expect(faulty.calls.log).toContain("forgetGenerator");
    const refused = await run({ rawErrs: () => 0, loadOk: () => false, saved });
    expect(refused.summary).toMatchObject({ loaded: 0, failed: 3 });
    expect(refused.calls.log).not.toContain("forgetGenerator");
  });

  test("the saved pair is the repaired builder when one repair clears the 50", async () => {
    const r = await run({ rawErrs: (id) => (id > "p10" ? 2 : 0), repairErrs: () => 0 });
    expect(r.saves).toEqual([{ population: "pop0", builder: "v1" }]);
    expect(r.events.filter((e) => e.type === "note").at(-1)).toMatchObject({ text: expect.stringContaining("fixed and saved") });
  });

  test("problems with the patient module go back to Claude, at most twice", async () => {
    const fixed = await run({ rawErrs: () => 0, popProblems: (k) => (k < 1 ? ["names repeat"] : []) });
    expect(fixed.calls.log.filter((l) => l === "repairPopulation")).toHaveLength(1);
    expect(fixed.saves).toEqual([{ population: "pop1", builder: "v0" }]);
    const hopeless = await run({ rawErrs: () => 0, popProblems: () => ["names repeat"] });
    expect(hopeless.calls.log.filter((l) => l === "repairPopulation")).toHaveLength(2);
    expect(hopeless.summary).toBeInstanceOf(Error);
    expect((hopeless.summary as Error).message).toContain("names repeat");
    expect(hopeless.saves).toEqual([]);
    expect(hopeless.events.at(-1)!.type).toBe("run_failed");
    expect(hopeless.calls.loaded).toEqual([]);
  });

  test("a failed run saves nothing", async () => {
    const deps = makeDeps({ rawErrs: () => 0 });
    const saves: any[] = [];
    deps.saveGenerator = async (_s, g) => { saves.push(g); };
    deps.writeBuilder = async () => { throw new Error("usage limit"); };
    const r = startRun({ scenario: "diabetes", n: 2, mode: "instant", deps, runsDir: tmp });
    await expect(r.done).rejects.toThrow("usage limit");
    expect(saves).toEqual([]);
  });

  test("the mode counts as a cohort mode, up to 500 patients", () => {
    expect(isCohortMode("instant")).toBe(true);
    expect(isCohortMode("code")).toBe(true);
    expect(isCohortMode("guided")).toBe(false);
    expect(maxPatients("instant")).toBe(500);
  });
});

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import { RunLog } from "./events.ts";
import type {
  Bundle, GeneratorMode, IssueCounts, Json, LlmBackend, LlmRequest, LlmResponse, LoadedRef, ScenarioConfig, Usage, ValidationIssue,
} from "./types.ts";
import type { Scenario, Sketch } from "./scenarios.ts";
import type { BuilderFailure, BuildResult } from "./builder.ts";

/** Everything the pipeline needs from other modules; tests pass fakes. */
export interface Deps {
  selectBackend(): Promise<LlmBackend>;
  loadScenario(name: string): Promise<Scenario>;
  listScenarios(): Promise<{ name: string; title: string }[]>;
  planPatients(backend: LlmBackend, scenario: Scenario, n: number): AsyncGenerator<Sketch[]>;
  planPatientsParallel(backend: LlmBackend, scenario: Scenario, n: number): AsyncGenerator<Sketch[]>;
  writeBuilder(backend: LlmBackend, scenario: Scenario): Promise<string>;
  repairBuilder(backend: LlmBackend, scenario: Scenario, code: string, failures: BuilderFailure[], total: number): Promise<string>;
  runBuilder(code: string, palette: Scenario["palette"], sketches: Sketch[]): Promise<Record<string, BuildResult>>;
  generateBundle(backend: LlmBackend, scenario: Scenario, sketch: Sketch, mode: GeneratorMode): Promise<Bundle>;
  repairBundle(backend: LlmBackend, scenario: Scenario, sketch: Sketch, bundle: Bundle, issues: ValidationIssue[]): Promise<Bundle>;
  normalize(bundle: Bundle, scenario: ScenarioConfig): { bundle: Bundle; fixes: string[] };
  validateBundle(bundle: Bundle): Promise<ValidationIssue[]>;
  checkCompleteness(scenario: Scenario, sketch: Sketch, bundle: Bundle): ValidationIssue[];
  countIssues(issues: ValidationIssue[]): IssueCounts;
  isError(i: ValidationIssue): boolean;
  checkAidbox(): Promise<void>;
  loadBundle(bundle: Bundle): Promise<
    { ok: true; refs: LoadedRef[]; patientLink?: string } | { ok: false; reason: string; outcome: Json }
  >;
  preload(paths: string[]): Promise<void>;
  /** IGs added by the user: loads it into the validator and Aidbox; returns a note for the user if Aidbox refused part of it. */
  prepareIg(scenario: ScenarioConfig): Promise<string | undefined>;
  deleteRefs(refs: LoadedRef[]): Promise<number>;
}

let realDeps: Deps | undefined;
export async function defaultDeps(): Promise<Deps> {
  if (realDeps) return realDeps;
  const [sc, llm, pl, ge, re, no, va, ai, bu, ig] = await Promise.all([
    import("./scenarios.ts"), import("./llm/index.ts"), import("./planner.ts"), import("./generator.ts"),
    import("./repairer.ts"), import("./normalize.ts"), import("./validator.ts"), import("./aidbox.ts"), import("./builder.ts"), import("./igs.ts"),
  ]);
  realDeps = {
    selectBackend: () => llm.selectBackend(),
    loadScenario: sc.loadScenario, listScenarios: sc.listScenarios, checkCompleteness: sc.checkCompleteness,
    planPatientsParallel: pl.planPatientsParallel, writeBuilder: bu.writeBuilder, repairBuilder: bu.repairBuilder, runBuilder: bu.runBuilder,
    planPatients: pl.planPatients, generateBundle: ge.generateBundle, repairBundle: re.repairBundle,
    normalize: no.normalize,
    validateBundle: va.validateBundle, countIssues: va.countIssues, isError: va.isError,
    checkAidbox: ai.checkAidbox, loadBundle: ai.loadBundle, preload: ai.preload, prepareIg: ig.prepareIg, deleteRefs: ai.deleteRefs,
  };
  return realDeps;
}

export function isValidatorDown(e: unknown): boolean {
  const x = e as any;
  return x?.constructor?.name === "ValidatorUnavailableError" || x?.name === "ValidatorUnavailableError";
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nameOf = (s: Sketch) => `${s.given} ${s.family}`.trim();

class Semaphore {
  private waiting: (() => void)[] = [];
  private free: number;
  constructor(n: number) { this.free = Math.max(1, n); }
  async acquire(): Promise<void> {
    if (this.free > 0) { this.free--; return; }
    await new Promise<void>((r) => this.waiting.push(r));
  }
  release(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.free++;
  }
}

class Aborted extends Error {}

export interface StageCount { errors: number; distinctErrors: number }
export interface Summary {
  scenario: string; mode: GeneratorMode; n: number; backend: string; models: Record<string, string>;
  finished: boolean; status: "running" | "done" | "failed"; failReason?: string;
  planned: number; loaded: number; failed: number; seconds: number; usage: Usage;
  /** Per stage: patients that reached it and their own counts; `carried` adds each finished patient's last count to stages it never reached, so stages are comparable over the same patients. */
  stages: Record<string, { reached: number; errors: number; distinctErrors: number;
    carried: { patients: number; errors: number; distinctErrors: number } }>;
  /** Sum over patients of their latest count. */
  latest: { patients: number; errors: number; distinctErrors: number };
  /** Finished patients by number of repairs used. */
  repairsUsed: Record<string, number>;
}

export interface StartOpts {
  scenario: string; n: number; k?: number; mode?: GeneratorMode;
  onEvent?: (e: import("./types.ts").RunEvent) => void;
  deps?: Deps;
  /** Tests only: where run dirs go. */
  runsDir?: string;
}

const stageKey = (s: "raw" | number) => (s === "raw" ? "raw" : `r${s}`);

export function startRun(opts: StartOpts): { runId: string; dir: string; log: RunLog; done: Promise<Summary> } {
  const runsDir = opts.runsDir ?? config.runsDir;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const base = `${stamp}-${opts.scenario.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  mkdirSync(runsDir, { recursive: true });
  // A plain mkdir is atomic, so two processes starting in the same second can't share a run dir.
  let runId = base;
  for (let i = 2; ; i++) {
    try { mkdirSync(join(runsDir, runId)); break; }
    catch (e) { if ((e as { code?: string }).code !== "EEXIST") throw e; runId = `${base}-${i}`; }
  }
  const dir = join(runsDir, runId);
  const log = new RunLog(runId, dir);
  if (opts.onEvent) log.subscribe(opts.onEvent);
  const done = execute(opts, log, dir);
  done.catch(() => {}); // callers that don't await `done` must not trigger an unhandled rejection
  return { runId, dir, log, done };
}

async function execute(opts: StartOpts, log: RunLog, dir: string): Promise<Summary> {
  const mode = opts.mode ?? "guided";
  const t0 = Date.now();
  const seconds = () => Math.round((Date.now() - t0) / 100) / 10;
  const stageNames = ["raw", ...Array.from({ length: config.maxRepairs + 1 }, (_, i) => `r${i}`)];
  const totalUsage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  const counts = new Map<string, Record<string, StageCount>>(); // patient -> stage -> counts
  const last = new Map<string, StageCount>();
  const finished = new Map<string, number>(); // patient -> repairs used
  const sketches: Sketch[] = [];
  const loadedList: { patientId: string; refs: LoadedRef[]; link?: string }[] = [];
  let loaded = 0, failed = 0;
  let aborted = false;
  let failReason: string | undefined;
  let backendName = "?";
  let models: Record<string, string> = { ...config.models };

  const write = (f: string, data: unknown) => writeFileSync(join(dir, f), JSON.stringify(data, null, 2));

  function summary(done: boolean): Summary {
    const stages: Summary["stages"] = {};
    for (const s of stageNames) {
      let reached = 0, errors = 0, distinct = 0, cp = 0, ce = 0, cd = 0;
      for (const [pid, byStage] of counts) {
        const c = byStage[s];
        if (c) { reached++; errors += c.errors; distinct += c.distinctErrors; }
        const carry = c ?? (finished.has(pid) ? last.get(pid) : undefined);
        if (carry) { cp++; ce += carry.errors; cd += carry.distinctErrors; }
      }
      stages[s] = { reached, errors, distinctErrors: distinct, carried: { patients: cp, errors: ce, distinctErrors: cd } };
    }
    const latest = { patients: last.size, errors: 0, distinctErrors: 0 };
    for (const c of last.values()) { latest.errors += c.errors; latest.distinctErrors += c.distinctErrors; }
    const repairsUsed: Record<string, number> = {};
    for (const r of finished.values()) repairsUsed[r] = (repairsUsed[r] ?? 0) + 1;
    return {
      scenario: opts.scenario, mode, n: opts.n, backend: backendName, models,
      finished: done, status: !done ? "running" : failReason ? "failed" : "done", ...(failReason ? { failReason } : {}),
      planned: sketches.length, loaded, failed, seconds: seconds(), usage: { ...totalUsage }, stages, latest, repairsUsed,
    };
  }
  const saveSummary = (done: boolean) => { const s = summary(done); write("summary.json", s); return s; };

  const fail = (reason: string) => {
    if (failReason) return;
    failReason = reason;
    aborted = true;
    log.emit({ type: "run_failed", reason });
  };

  try {
    const deps = opts.deps ?? (await defaultDeps());
    const backend0 = await deps.selectBackend();
    const scenario = await deps.loadScenario(opts.scenario);
    backendName = backend0.name;
    log.emit({ type: "run_started", scenario: opts.scenario, title: scenario.config.title, mode, n: opts.n, backend: backendName, models: config.models });

    // Preflight, before any LLM call.
    try { await deps.checkAidbox(); } catch (e) { throw new Error(msg(e)); }
    try { await deps.validateBundle({ resourceType: "Bundle", type: "transaction", entry: [] }); }
    catch (e) { throw new Error(isValidatorDown(e) ? `Validator is not reachable: ${msg(e)}` : `Validator preflight failed: ${msg(e)}`); }
    if (scenario.config.igSource) {
      const note = await deps.prepareIg(scenario.config);
      if (note) log.emit({ type: "note", text: note });
    } else {
      try { await deps.preload(scenario.config.aidboxPreload ?? []); }
      catch (e) { throw new Error(`Aidbox refused the scenario's preload: ${msg(e)}`); }
    }

    // LLM calls go through the semaphore and the usage log.
    const sem = new Semaphore(opts.k ?? (mode === "code" ? config.codeModeConcurrency : config.concurrency[backend0.name]) ?? 3);
    const backend: LlmBackend = {
      name: backend0.name,
      async complete(req: LlmRequest): Promise<LlmResponse> {
        await sem.acquire();
        const t = Date.now();
        try {
          if (aborted) throw new Aborted("run aborted");
          const res = await backend0.complete(req);
          const u = res.usage ?? ({} as Usage);
          totalUsage.input += u.input ?? 0; totalUsage.output += u.output ?? 0;
          totalUsage.cacheRead += u.cacheRead ?? 0; totalUsage.cacheWrite += u.cacheWrite ?? 0;
          totalUsage.costUsd = (totalUsage.costUsd ?? 0) + (u.costUsd ?? 0);
          log.appendJsonl("usage.jsonl", { role: req.role, seconds: (Date.now() - t) / 1000, ...u, stopReason: res.stopReason });
          return res;
        } catch (e) {
          log.appendJsonl("usage.jsonl", { role: req.role, seconds: (Date.now() - t) / 1000, error: msg(e) });
          throw e;
        } finally { sem.release(); }
      },
    };

    const check = () => { if (aborted) throw new Aborted("run aborted"); };

    const validate = async (sketch: Sketch, b: Bundle) =>
      [...(await deps.validateBundle(b)), ...deps.checkCompleteness(scenario, sketch, b)];

    /** Raw validation never throws on odd output; other failures become one synthetic error. */
    async function validateRaw(sketch: Sketch, b: Bundle): Promise<ValidationIssue[]> {
      try { return await validate(sketch, b); }
      catch (e) {
        if (isValidatorDown(e)) throw e;
        return [{ severity: "error", message: `Raw output could not be validated: ${msg(e)}`, expression: "Bundle", messageId: "LOCAL_raw_unvalidatable" }];
      }
    }

    function record(pid: string, stage: "raw" | number, issues: ValidationIssue[], bundle: Bundle) {
      const c = deps.countIssues(issues);
      const sc: StageCount = { errors: c.errors, distinctErrors: c.distinctErrors };
      const m = counts.get(pid) ?? {};
      m[stageKey(stage)] = sc;
      counts.set(pid, m);
      last.set(pid, sc);
      const entries: Json[] = Array.isArray(bundle?.entry) ? bundle.entry : [];
      for (const i of issues) {
        log.appendJsonl("issues.jsonl", {
          patientId: pid, stage, ...i,
          resourceType: i.entryIndex != null ? entries[i.entryIndex]?.resource?.resourceType : undefined,
        });
      }
      write(`${pid}/${stage === "raw" ? "raw" : `round${stage}`}.issues.json`, issues);
      return c;
    }

    type DoneExtra = { stage?: string; reason?: string; link?: string };
    function finishPatient(pid: string, rounds: number, status: "loaded" | "failed", extra: DoneExtra = {}) {
      finished.set(pid, rounds);
      if (status === "loaded") loaded++; else failed++;
      log.emit({ type: "patient_done", patientId: pid, status, rounds, ...extra });
      saveSummary(false);
    }

    async function load(pid: string, rounds: number, bundle: Bundle) {
      const res = await deps.loadBundle(bundle);
      if (!res.ok) {
        write(`${pid}/load-outcome.json`, res.outcome);
        return finishPatient(pid, rounds, "failed", { stage: "load", reason: res.reason });
      }
      loadedList.push({ patientId: pid, refs: res.refs, link: res.patientLink });
      write("loaded.json", loadedList);
      finishPatient(pid, rounds, "loaded", { link: res.patientLink });
    }

    /** Code mode: one LLM-written function builds every patient, and a repair fixes the function, so all patients move together. */
    async function processCohort(sketches: Sketch[], firstCode: Promise<string>) {
      const services = new Semaphore(config.serviceConcurrency);
      const limited = async (f: () => Promise<void>) => { await services.acquire(); try { await f(); } finally { services.release(); } };
      let code: string;
      try { code = await firstCode; }
      catch { return; } // already reported where firstCode was started
      const lastIssues = new Map<string, ValidationIssue[]>();
      let todo = sketches;
      let repairError = "";
      for (let k = 0; todo.length && !aborted; k++) {
        writeFileSync(join(dir, `builder.v${k}.mjs`), code);
        log.emit({ type: "builder", round: k, status: "ready" });
        const built = await deps.runBuilder(code, scenario.palette, todo);
        await Promise.all(todo.map((sketch) => limited(async () => {
          const pid = sketch.id;
          let stage = "validate";
          if (aborted) return;
          mkdirSync(join(dir, pid), { recursive: true });
          const empty: Bundle = { resourceType: "Bundle", type: "transaction", entry: [] };
          try {
            const r = built[pid]!;
            let bundle = "bundle" in r ? r.bundle : empty;
            const broken: ValidationIssue[] = "error" in r ? [{ severity: "error", message: r.error, expression: "build()", messageId: "LOCAL_builder" }] : [];
            if (k === 0) {
              write(`${pid}/raw.bundle.json`, bundle);
              const c = record(pid, "raw", broken.length ? broken : await validateRaw(sketch, bundle), bundle);
              log.emit({ type: "raw", patientId: pid, errors: c.errors, distinctErrors: c.distinctErrors, warnings: c.warnings });
            }
            let issues = broken;
            if (!broken.length) {
              const n = deps.normalize(bundle, scenario.config);
              bundle = n.bundle;
              log.emit({ type: "normalized", patientId: pid, round: k, fixes: n.fixes });
              issues = await validate(sketch, bundle);
            }
            write(`${pid}/round${k}.bundle.json`, bundle);
            const c = record(pid, k, issues, bundle);
            lastIssues.set(pid, issues);
            log.emit({ type: "round", patientId: pid, round: k, errors: c.errors, distinctErrors: c.distinctErrors, warnings: c.warnings });
            if (c.errors === 0 && !aborted) { stage = "load"; await load(pid, k, bundle); }
          } catch (e) {
            if (isValidatorDown(e)) return fail(`Validator became unreachable: ${msg(e)}`);
            finishPatient(pid, k, "failed", { stage, reason: msg(e) });
          }
        })));
        todo = todo.filter((s) => !finished.has(s.id));
        if (!todo.length || aborted) return;
        if (k < config.maxRepairs) {
          log.emit({ type: "builder", round: k + 1, status: "repairing" });
          try {
            code = await deps.repairBuilder(backend, scenario, code, todo.map((sketch) => ({ sketch, issues: lastIssues.get(sketch.id)! })), sketches.length);
            continue;
          } catch (e) {
            if (e instanceof Aborted) return;
            repairError = ` (repairing the generator failed: ${msg(e)})`;
            log.emit({ type: "builder", round: k + 1, status: "failed", reason: msg(e) });
          }
        }
        for (const s of todo) finishPatient(s.id, k, "failed", { stage: "repair", reason: `${last.get(s.id)!.errors} errors remain after ${k} generator fix${k === 1 ? "" : "es"}${repairError}` });
        return;
      }
    }

    async function processPatient(sketch: Sketch) {
      const pid = sketch.id;
      mkdirSync(join(dir, pid), { recursive: true });
      let stage = "generate";
      let rounds = 0;
      let lastRepairError: string | undefined;
      const done = (status: "loaded" | "failed", extra: DoneExtra = {}) => finishPatient(pid, rounds, status, extra);
      try {
        check();
        const generated = await deps.generateBundle(backend, scenario, sketch, mode);
        write(`${pid}/raw.bundle.json`, generated);
        stage = "validate";
        check();
        const rawIssues = await validateRaw(sketch, generated);
        const rc = record(pid, "raw", rawIssues, generated);
        log.emit({ type: "raw", patientId: pid, errors: rc.errors, distinctErrors: rc.distinctErrors, warnings: rc.warnings });

        stage = "normalize";
        let n = deps.normalize(generated, scenario.config);
        let bundle = n.bundle;
        log.emit({ type: "normalized", patientId: pid, round: 0, fixes: n.fixes });
        stage = "validate";
        check();
        let issues = await validate(sketch, bundle);
        write(`${pid}/round0.bundle.json`, bundle);
        let c = record(pid, 0, issues, bundle);
        log.emit({ type: "round", patientId: pid, round: 0, errors: c.errors, distinctErrors: c.distinctErrors, warnings: c.warnings });

        for (let k = 1; k <= config.maxRepairs && c.errors > 0; k++) {
          rounds = k;
          check();
          try {
            const repaired = await deps.repairBundle(backend, scenario, sketch, bundle, issues.filter(deps.isError));
            n = deps.normalize(repaired, scenario.config);
            log.emit({ type: "normalized", patientId: pid, round: k, fixes: n.fixes });
            check();
            const newIssues = await validate(sketch, n.bundle);
            bundle = n.bundle; issues = newIssues;
            write(`${pid}/round${k}.bundle.json`, bundle);
            c = record(pid, k, issues, bundle);
            log.emit({ type: "round", patientId: pid, round: k, errors: c.errors, distinctErrors: c.distinctErrors, warnings: c.warnings });
          } catch (e) {
            if (e instanceof Aborted || isValidatorDown(e)) throw e;
            lastRepairError = msg(e); // this round is used up; keep the previous bundle
          }
        }

        if (c.errors > 0) {
          stage = "repair";
          const why = `${c.errors} errors remain after ${rounds} repair${rounds === 1 ? "" : "s"}`;
          return done("failed", { stage, reason: lastRepairError ? `${why} (last repair failed: ${lastRepairError})` : why });
        }

        stage = "load";
        check();
        await load(pid, rounds, bundle);
      } catch (e) {
        if (e instanceof Aborted) return; // the run is already failed; leave the patient unfinished
        if (isValidatorDown(e)) return fail(`Validator became unreachable: ${msg(e)}`);
        done("failed", { stage, reason: msg(e) });
      }
    }

    // Plan, starting each chunk's patients as soon as it arrives.
    const running: Promise<void>[] = [];
    // The function depends only on the sketch schema, so it's written while the patients are planned.
    let firstCode: Promise<string> | undefined;
    if (mode === "code") {
      log.emit({ type: "builder", round: 0, status: "writing" });
      firstCode = deps.writeBuilder(backend, scenario);
      // Report it right away, so no more planning is paid for.
      firstCode.catch((e) => {
        if (e instanceof Aborted) return;
        log.emit({ type: "builder", round: 0, status: "failed", reason: msg(e) });
        fail(`Writing the generator failed: ${msg(e)}`);
      });
    }
    const plan = (b: LlmBackend, s: Scenario, n: number) => (mode === "code" ? deps.planPatientsParallel(b, s, n) : deps.planPatients(b, s, n));
    let planError: string | undefined;
    try {
      for await (const chunk of plan(backend, scenario, opts.n)) {
        if (aborted) break;
        sketches.push(...chunk);
        write("plan.json", sketches);
        log.emit({ type: "plan_ready", patients: chunk.map((s) => ({ id: s.id, name: nameOf(s) })) });
        if (!firstCode) for (const s of chunk) running.push(processPatient(s));
      }
    } catch (e) {
      if (!(e instanceof Aborted)) planError = msg(e); // patients already planned still finish
    }
    if (firstCode && sketches.length) running.push(processCohort(sketches.sort((a, b) => a.id.localeCompare(b.id)), firstCode));
    await Promise.all(running);
    if (planError) fail(`Planning failed after ${sketches.length} of ${opts.n} patients: ${planError}`);
    if (!failReason && sketches.length === 0) fail("The planner returned no patients");
    models = { ...config.models };
    const s = saveSummary(true);
    if (!failReason) log.emit({ type: "run_done", loaded, failed, seconds: s.seconds, usage: s.usage });
    if (failReason) throw new Error(failReason);
    return s;
  } catch (e) {
    if (!failReason) fail(msg(e));
    saveSummary(true);
    throw e instanceof Error ? e : new Error(String(e));
  }
}

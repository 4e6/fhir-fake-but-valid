import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import { RunLog } from "./events.ts";
import type {
  Bundle, GeneratorMode, IssueCounts, Json, LlmBackend, LlmRequest, LlmResponse, LoadedRef, ScenarioConfig, Usage, ValidationIssue,
} from "./types.ts";
import type { Scenario, Sketch } from "./scenarios.ts";

/** Everything the pipeline needs from other modules; tests pass fakes. */
export interface Deps {
  selectBackend(): Promise<LlmBackend>;
  loadScenario(name: string): Promise<Scenario>;
  listScenarios(): Promise<{ name: string; title: string }[]>;
  planPatients(backend: LlmBackend, scenario: Scenario, n: number): AsyncGenerator<Sketch[]>;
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
  deleteRefs(refs: LoadedRef[]): Promise<number>;
}

let realDeps: Deps | undefined;
export async function defaultDeps(): Promise<Deps> {
  if (realDeps) return realDeps;
  const [sc, llm, pl, ge, re, no, va, ai] = await Promise.all([
    import("./scenarios.ts"), import("./llm/index.ts"), import("./planner.ts"), import("./generator.ts"),
    import("./repairer.ts"), import("./normalize.ts"), import("./validator.ts"), import("./aidbox.ts"),
  ]);
  realDeps = {
    selectBackend: () => llm.selectBackend(),
    loadScenario: sc.loadScenario, listScenarios: sc.listScenarios, checkCompleteness: sc.checkCompleteness,
    planPatients: pl.planPatients, generateBundle: ge.generateBundle, repairBundle: re.repairBundle,
    normalize: no.normalize,
    validateBundle: va.validateBundle, countIssues: va.countIssues, isError: va.isError,
    checkAidbox: ai.checkAidbox, loadBundle: ai.loadBundle, preload: ai.preload, deleteRefs: ai.deleteRefs,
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
    try { await deps.preload(scenario.config.aidboxPreload ?? []); }
    catch (e) { throw new Error(`Aidbox refused the scenario's preload: ${msg(e)}`); }

    // LLM calls go through the semaphore and the usage log.
    const sem = new Semaphore(opts.k ?? config.concurrency[backend0.name] ?? 3);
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

    async function processPatient(sketch: Sketch) {
      const pid = sketch.id;
      mkdirSync(join(dir, pid), { recursive: true });
      let stage = "generate";
      let rounds = 0;
      let lastRepairError: string | undefined;
      const done = (status: "loaded" | "failed", extra: { stage?: string; reason?: string; link?: string } = {}) => {
        finished.set(pid, rounds);
        if (status === "loaded") loaded++; else failed++;
        log.emit({ type: "patient_done", patientId: pid, status, rounds, ...extra });
        saveSummary(false);
      };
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
        const res = await deps.loadBundle(bundle);
        if (!res.ok) {
          write(`${pid}/load-outcome.json`, res.outcome);
          return done("failed", { stage: "load", reason: res.reason });
        }
        loadedList.push({ patientId: pid, refs: res.refs, link: res.patientLink });
        write("loaded.json", loadedList);
        done("loaded", { link: res.patientLink });
      } catch (e) {
        if (e instanceof Aborted) return; // the run is already failed; leave the patient unfinished
        if (isValidatorDown(e)) return fail(`Validator became unreachable: ${msg(e)}`);
        done("failed", { stage, reason: msg(e) });
      }
    }

    // Plan, starting each chunk's patients as soon as it arrives.
    const running: Promise<void>[] = [];
    let planError: string | undefined;
    try {
      for await (const chunk of deps.planPatients(backend, scenario, opts.n)) {
        if (aborted) break;
        sketches.push(...chunk);
        write("plan.json", sketches);
        log.emit({ type: "plan_ready", patients: chunk.map((s) => ({ id: s.id, name: nameOf(s) })) });
        for (const s of chunk) running.push(processPatient(s));
      }
    } catch (e) {
      if (!(e instanceof Aborted)) planError = msg(e); // patients already planned still finish
    }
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

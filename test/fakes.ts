import type { Deps } from "../src/pipeline.ts";
import type { Bundle, ValidationIssue } from "../src/types.ts";

export class ValidatorUnavailableError extends Error {}

/** A bundle whose single Patient says how many errors it has. */
export const bundleWith = (errs: number, extra: Record<string, unknown> = {}): Bundle =>
  ({ resourceType: "Bundle", type: "transaction", entry: [{ resource: { resourceType: "Patient", errs, ...extra } }] }) as Bundle;

export interface FakeOpts {
  /** errors in the generated bundle, by patient id (default 3) */
  rawErrs?: (id: string) => number;
  /** errors after each repair: repairs[k-1]; default drops to 0 on the first repair */
  repairErrs?: (id: string, k: number) => number;
  generateThrows?: (id: string) => boolean;
  repairThrows?: (id: string, k: number) => boolean;
  validatorDown?: () => boolean;
  chunks?: number[]; // chunk sizes of the plan
  loadOk?: (id: string) => boolean;
  delay?: number;
  planDelay?: number;
  /** instant mode: a saved pair, problems the patient module has on each check (default none), and where saves go */
  saved?: { population: string; builder: string };
  popProblems?: (check: number) => string[];
  saves?: { population: string; builder: string }[];
  calls?: { concurrent: number; max: number; loaded: string[]; log: string[] };
}

export function makeDeps(o: FakeOpts = {}): Deps {
  const calls = o.calls ?? { concurrent: 0, max: 0, loaded: [], log: [] };
  const llm = async <T>(f: () => T): Promise<T> => {
    calls.concurrent++; calls.max = Math.max(calls.max, calls.concurrent);
    try { await Bun.sleep(o.delay ?? 5); return f(); } finally { calls.concurrent--; }
  };
  const backend = {
    name: "claude-code" as const,
    async complete(req: any) {
      return llm(() => ({ text: "", stopReason: "end_turn", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 } }));
    },
  };
  let seq = 0;
  const attempts = new Map<string, number>();
  let checks = 0;
  return {
    selectBackend: async () => backend,
    loadScenario: async (name: string) => ({ config: { name, title: "Fake " + name, aidboxPreload: [], profiles: {} }, text: "", systemPrompt: "", palette: [], sketchSchema: null }) as any,
    listScenarios: async () => [{ name: "diabetes", title: "Diabetes" }, { name: "chile", title: "Chile" }],
    async *planPatients(b: any, _s: any, n: number) {
      const sizes = o.chunks ?? [n];
      let i = 0;
      for (const size of sizes) {
        if (i > 0) await Bun.sleep(o.planDelay ?? 0);
        await b.complete({ role: "planner", system: "", user: "", maxTokens: 1 });
        const chunk = Array.from({ length: size }, () => { i++; const id = "p" + String(i).padStart(2, "0"); return { id, given: "Ann" + i, family: "Doe" }; });
        yield chunk as any;
      }
    },
    planPatientsParallel(b: any, sc: any, n: number) { return (this as any).planPatients(b, sc, n); },
    async writeBuilder(b: any) { await b.complete({ role: "generator", system: "", user: "", maxTokens: 1 }); return "v0"; },
    async repairBuilder(b: any, _s: any, code: string) {
      await b.complete({ role: "repairer", system: "", user: "", maxTokens: 1 });
      const k = Number(code.slice(1)) + 1;
      if (o.repairThrows?.("builder", k)) throw new Error("repair exploded");
      return "v" + k;
    },
    async runBuilder(code: string, _p: any, sketches: any[]) {
      const k = Number(code.slice(1));
      return Object.fromEntries(sketches.map((s) => [s.id, { bundle: bundleWith(k ? (o.repairErrs ?? (() => 0))(s.id, k) : (o.rawErrs ?? (() => 3))(s.id), { pid: s.id, k }) }]));
    },
    async writePopulation(b: any) { await b.complete({ role: "generator", system: "", user: "", maxTokens: 1 }); calls.log.push("writePopulation"); return "pop0"; },
    async checkPopulation() { const k = checks++; return o.popProblems?.(k) ?? []; },
    async repairPopulation(b: any, _s: any, code: string) { await b.complete({ role: "repairer", system: "", user: "", maxTokens: 1 }); calls.log.push("repairPopulation"); return "pop" + (Number(code.slice(3)) + 1); },
    async runPopulation(_code: string, _s: any, n: number, seed: number) {
      calls.log.push(`runPopulation ${n} ${seed}`);
      const sketches = Array.from({ length: n }, (_, i) => ({ id: "p" + String(i + 1).padStart(2, "0"), given: "Ann" + i, family: "Doe" + seed % 1000 }));
      return { sketches: sketches as any, facts: [{ label: "Kidney disease", target: 0.3, actual: 0.3 }] };
    },
    async loadGenerator() { return o.saved ? { ...o.saved, key: "k", savedAt: "" } : undefined; },
    async saveGenerator(_s: any, g: any) { o.saves?.push(g); },
    async forgetGenerator() { calls.log.push("forgetGenerator"); },
    async generateBundle(b: any, _s: any, sk: any) {
      await b.complete({ role: "generator", system: "", user: "", maxTokens: 1 });
      if (o.generateThrows?.(sk.id)) throw new Error("LLM exploded");
      return bundleWith((o.rawErrs ?? (() => 3))(sk.id), { pid: sk.id, k: 0 });
    },
    async repairBundle(b: any, _s: any, _sk: any, bundle: any) {
      const pid = bundle.entry[0].resource.pid, k = (attempts.get(pid) ?? 0) + 1;
      attempts.set(pid, k);
      await b.complete({ role: "repairer", system: "", user: "", maxTokens: 1 });
      if (o.repairThrows?.(pid, k)) throw new Error("repair exploded");
      return bundleWith((o.repairErrs ?? (() => 0))(pid, k), { pid, k });
    },
    normalize: (bundle: any) => ({ bundle, fixes: ["fake fix"] }),
    async validateBundle(bundle: any) {
      if (o.validatorDown?.()) throw new ValidatorUnavailableError("down");
      const e = bundle.entry?.[0]?.resource?.errs ?? 0;
      return Array.from({ length: e }, (_, i): ValidationIssue => ({ severity: "error", message: "bad " + i, expression: "Bundle.entry[0].resource.x", messageId: "m" + i, entryIndex: 0 }));
    },
    checkCompleteness: () => [],
    countIssues: (issues: ValidationIssue[]) => ({ errors: issues.length, distinctErrors: issues.length, warnings: 0 }),
    isError: (i: ValidationIssue) => i.severity === "error" || i.severity === "fatal",
    checkAidbox: async () => {},
    async loadBundle(bundle: any) {
      const pid = bundle.entry[0].resource.pid;
      calls.loaded.push(pid);
      if (o.loadOk && !o.loadOk(pid)) return { ok: false as const, reason: "Aidbox said no", outcome: { resourceType: "OperationOutcome", issue: [] } };
      return { ok: true as const, refs: [{ resourceType: "Patient", id: "x" + ++seq }], patientLink: "http://aidbox/p/" + pid };
    },
    preload: async () => {},
    prepareIg: async () => undefined,
    deleteRefs: async (r: any[]) => r.length,
  } as Deps;
}

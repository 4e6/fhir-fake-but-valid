import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { config } from "./config.ts";
import { defaultDeps, startRun, type Summary } from "./pipeline.ts";
import type { IgRecord, Job } from "./igs.ts";
import { GENERATOR_MODES, maxPatients, type GeneratorMode, type LoadedRef, type RunEvent } from "./types.ts";

const tty = !!process.stdout.isTTY;
const c = (code: number, s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = (s: string) => c(31, s), green = (s: string) => c(32, s), dim = (s: string) => c(2, s), bold = (s: string) => c(1, s);

const USAGE = `Usage:
  bun run src/cli.ts run --scenario <name> --n <1..200, code and instant modes 1..500> [--mode guided|memory|code|instant] [--k <concurrency>]
  bun run src/cli.ts ig load <package[#version]>      load an IG from the FHIR registry
  bun run src/cli.ts ig create "<description>"        have Claude write one
  bun run src/cli.ts ig prepare <id> [--profiles <name,name>] [--patients "<description>"]
  bun run src/cli.ts ig list
  bun run src/cli.ts palette verify <scenario>
  bun run src/cli.ts cleanup <runDir|all>
  bun run src/cli.ts report <runDir>`;

type FactsEvent = Extract<RunEvent, { type: "facts" }>;
const factsText = (e: FactsEvent) => `${e.reused ? "reused saved functions" : "functions written"}: ${
  e.facts.map((f) => `${f.label}: asked ${Math.round(f.target * 100)}%, got ${f.actual === null ? "-" : Math.round(f.actual * 100) + "%"}`).join("; ") || "no proportions stated"}`;

function die(message: string, code = 2): never {
  console.error(message);
  process.exit(code);
}

function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) die(`Unexpected argument: ${a}\n${USAGE}`);
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--")) die(`Missing value for ${a}\n${USAGE}`);
    out[a.slice(2)] = v;
    i++;
  }
  return out;
}

function intFlag(v: string | undefined, name: string, lo: number, hi: number): number | undefined {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < lo || Number(v) > hi) die(`--${name} must be an integer from ${lo} to ${hi}, got "${v}"`);
  return Number(v);
}

function resolveRunDir(arg: string): string {
  const p = isAbsolute(arg) || arg.includes("/") ? resolve(arg) : join(config.runsDir, arg);
  if (!existsSync(p)) die(`Run directory not found: ${p}`);
  return p;
}

// ---- live table -----------------------------------------------------------

interface Row { name: string; stages: Record<string, number>; status: string; reason?: string; link?: string }

export function applyToTable(rows: Map<string, Row>, e: RunEvent): void {
  switch (e.type) {
    case "plan_ready":
      for (const p of e.patients) rows.set(p.id, { name: p.name, stages: {}, status: "waiting" });
      break;
    case "raw": { const r = rows.get(e.patientId); if (r) { r.stages.raw = e.distinctErrors; r.status = "fixing"; } break; }
    case "round": { const r = rows.get(e.patientId); if (r) r.stages[`r${e.round}`] = e.distinctErrors; break; }
    case "patient_done": {
      const r = rows.get(e.patientId);
      if (r) { r.status = e.status; r.reason = e.reason ? `${e.stage}: ${e.reason}` : undefined; r.link = e.link; }
      break;
    }
  }
}

function cell(n: number | undefined): string {
  if (n === undefined) return dim("  .");
  const s = String(n).padStart(3);
  return n === 0 ? green(s) : red(s);
}

export function renderTable(rows: Map<string, Row>, header: string[], size?: { columns: number; rows: number }): string[] {
  const lines = [...header];
  const stages = ["raw", "r0", "r1", "r2", "r3"];
  lines.push(dim(`${"id".padEnd(5)}${"name".padEnd(26)}${stages.map((s) => s.padStart(4)).join("")}  status`));
  let total: number | undefined, lo = 0, fa = 0;
  // Redrawing only works while the table fits the terminal: hide finished rows first, then whatever is still too much.
  const room = size ? Math.max(1, size.rows - header.length - 4) : Infinity;
  const visible = new Set([...rows].sort((a, b) => Number(a[1].status === "loaded") - Number(b[1].status === "loaded")).slice(0, room).map(([id]) => id));
  const reasonWidth = size ? Math.max(0, size.columns - 66) : 80;
  for (const [id, r] of rows) {
    const known = Object.values(r.stages);
    if (known.length) total = (total ?? 0) + (r.stages[stages.filter((s) => s in r.stages).pop()!] ?? 0);
    if (r.status === "loaded") lo++;
    if (r.status === "failed") fa++;
    if (!visible.has(id)) continue;
    const st = r.status === "loaded" ? green("loaded") : r.status === "failed" ? red("FAILED") : dim(r.status);
    lines.push(`${id.padEnd(5)}${r.name.slice(0, 24).padEnd(26)}${stages.map((s) => cell(r.stages[s])).join(" ")}  ${st}${r.reason ? dim("  " + r.reason.replace(/\s+/g, " ").slice(0, reasonWidth)) : ""}`);
  }
  if (visible.size < rows.size) lines.push(dim(`… ${rows.size - visible.size} more`));
  lines.push(bold(`errors now: ${total === undefined ? "-" : total}   loaded ${lo}   failed ${fa}   of ${rows.size} planned`));
  return lines;
}

// ---- commands -------------------------------------------------------------

async function cmdRun(args: string[]): Promise<number> {
  const f = parseFlags(args);
  if (!f.scenario) die(`--scenario is required\n${USAGE}`);
  const mode = (f.mode ?? "guided") as GeneratorMode;
  if (!GENERATOR_MODES.includes(mode)) die(`--mode must be one of ${GENERATOR_MODES.join(", ")}, got "${mode}"`);
  const n = intFlag(f.n, "n", 1, maxPatients(mode));
  if (n === undefined) die(`--n is required\n${USAGE}`);
  const k = intFlag(f.k, "k", 1, 32);
  const deps = await defaultDeps();
  const known = (await deps.listScenarios()).map((s) => s.name);
  if (!known.includes(f.scenario)) die(`Unknown scenario "${f.scenario}". Available: ${known.join(", ")}`);

  const rows = new Map<string, Row>();
  const header: string[] = [];
  let drawn = 0, factsLine = "";
  const draw = () => {
    const width = process.stdout.columns || 80;
    const lines = renderTable(rows, header.map((h) => h.length > width ? dim(h.replace(/\x1b\[\d+m/g, "").slice(0, width - 1)) : h), { columns: width, rows: process.stdout.rows || 24 });
    if (drawn) process.stdout.write(`\x1b[${drawn}A`);
    process.stdout.write(lines.map((l) => `\x1b[2K${l}`).join("\n") + "\n\x1b[J");
    drawn = lines.length;
  };
  const plain = (e: RunEvent) => {
    if (e.type === "plan_ready") console.log(`planned: ${e.patients.map((p) => `${p.id} ${p.name}`).join(", ")}`);
    else if (e.type === "builder") console.log(`generator v${e.round}: ${e.status}${e.reused ? " (saved)" : ""}${e.reason ? ` (${e.reason})` : ""}`);
    else if (e.type === "facts") console.log(factsText(e));
    else if (e.type === "raw") console.log(`${e.patientId} raw ${e.distinctErrors} errors`);
    else if (e.type === "round") console.log(`${e.patientId} r${e.round} ${e.distinctErrors} errors`);
    else if (e.type === "patient_done") console.log(`${e.patientId} ${e.status.toUpperCase()} after ${e.rounds} repairs${e.reason ? ` (${e.stage}: ${e.reason})` : ""}`);
    else if (e.type === "note") console.log(`NOTE: ${e.text}`);
    else if (e.type === "run_failed") console.log(`RUN FAILED: ${e.reason}`);
  };
  let started = false;
  const { runId, dir, done } = startRun({
    scenario: f.scenario, n, k, mode, deps,
    onEvent: (e) => {
      if (e.type === "run_started") {
        started = true;
        header.push(bold(`Fake but Valid: ${e.title}`), dim(`first draft: ${e.mode}   backend ${e.backend}   run ${dir}`), "");
        if (!tty) console.log(`run dir: ${dir}\nbackend: ${e.backend}`);
      }
      if (e.type === "facts") factsLine = factsText(e);
      applyToTable(rows, e);
      if (tty) draw(); else plain(e);
    },
  });
  console.log(`starting run ${runId} ...`);
  let summary: Summary | undefined;
  try { summary = await done; }
  catch (e) {
    if (tty && started) draw();
    console.error(red(`Run failed: ${e instanceof Error ? e.message : e}`));
    console.error(`Run dir: ${dir}`);
    return 1;
  }
  if (tty) draw();
  const s = summary;
  const flow = ["raw", "r0", "r1", "r2", "r3"].filter((k2) => s.stages[k2]?.reached).map((k2) => `${k2} ${s.stages[k2]!.carried.distinctErrors}`).join(" -> ");
  console.log(`\nerrors (same patients, carried forward): ${flow}`);
  if (tty && factsLine) console.log(factsLine);
  console.log(`loaded ${s.loaded}, failed ${s.failed} of ${s.planned} planned, ${s.seconds}s, cost $${(s.usage.costUsd ?? 0).toFixed(2)}`);
  console.log(`run dir: ${dir}`);
  return s.loaded > 0 ? 0 : 1;
}

async function cmdIg(args: string[]): Promise<number> {
  const igs = await import("./igs.ts");
  const [sub, target, ...rest] = args;
  const show = (r: IgRecord) => {
    console.log(`${r.id}: ${r.title} [${r.status}]${r.error ? ` ${r.error}` : ""}`);
    for (const p of r.profiles) console.log(`  ${r.chosen.includes(p.url) ? "*" : " "} ${p.url.split("/").pop()} (${p.type}) needs: ${p.needs.join(", ") || "-"}`);
    for (const x of r.aidboxRefused ?? []) console.log(`  Aidbox refused ${x.resource}: ${x.reason}`);
  };
  if (sub === "list") { for (const r of igs.listIgs()) console.log(`${r.id.padEnd(42)} ${r.status.padEnd(8)} ${r.title}`); return 0; }
  if (!target) die(USAGE);
  let job: Job;
  if (sub === "load") job = igs.startLoad(target);
  else if (sub === "create") job = igs.startCreate(target);
  else if (sub === "prepare") {
    const f = parseFlags(rest), r = igs.readIg(target);
    if (!r) die(`No IG "${target}"; see: ig list`);
    const names = f.profiles?.split(",");
    const urls = names ? names.map((n) => r.profiles.find((p) => p.url.split("/").pop() === n)?.url ?? die(`No profile "${n}" in this IG`)) : r.chosen;
    job = igs.startPrepare(target, urls, f.patients ?? r.population);
  } else die(USAGE);
  let step = "";
  const timer = setInterval(() => { if (job.record.step && job.record.step !== step) console.log(`${(step = job.record.step)}...`); }, 200);
  const r = await job.done;
  clearInterval(timer);
  show(r);
  return r.status === "failed" ? 1 : 0;
}

async function cmdCleanup(args: string[]): Promise<number> {
  const target = args[0];
  if (!target) die(`cleanup needs a run dir or "all"\n${USAGE}`);
  const dirs = target === "all"
    ? (existsSync(config.runsDir) ? readdirSync(config.runsDir).map((d) => join(config.runsDir, d)) : [])
    : [resolveRunDir(target)];
  const deps = await defaultDeps();
  let code = 0, any = false;
  for (const d of dirs) {
    const f = join(d, "loaded.json");
    if (!existsSync(f)) { if (target !== "all") console.log(`${d}: nothing to clean (no loaded.json)`); continue; }
    any = true;
    let refs: LoadedRef[];
    try { refs = (JSON.parse(readFileSync(f, "utf8")) as { refs: LoadedRef[] }[]).flatMap((p) => p.refs); }
    catch (e) { console.error(`${d}: cannot read loaded.json: ${e}`); code = 1; continue; }
    try {
      const deleted = await deps.deleteRefs(refs);
      if (deleted >= refs.length) {
        renameSync(f, join(d, "loaded.cleaned.json"));
        console.log(`${d}: deleted ${deleted} of ${refs.length} resources`);
      } else {
        console.error(`${d}: deleted only ${deleted} of ${refs.length} resources; loaded.json kept, run cleanup again`);
        code = 1;
      }
    } catch (e) {
      console.error(`${d}: cleanup failed: ${e instanceof Error ? e.message : e}`);
      code = 1;
    }
  }
  if (!any && target === "all") console.log("nothing to clean");
  return code;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "run": return cmdRun(rest);
    case "ig": return cmdIg(rest);
    case "cleanup": return cmdCleanup(rest);
    case "palette": {
      if (rest[0] !== "verify" || !rest[1]) die(`Usage: palette verify <scenario>`);
      const { verifyPalette } = await import("./palette.ts");
      const rows = await verifyPalette(rest[1]);
      for (const r of rows) console.log(`${r.status.padEnd(8)} ${r.key.padEnd(18)} ${r.code.padEnd(12)} ${r.display}`);
      return rows.some((r) => r.status === "unknown") ? 1 : 0;
    }
    case "report": {
      if (!rest[0]) die(`Usage: report <runDir>`);
      const { buildReport } = await import("./report.ts");
      console.log(buildReport(resolveRunDir(rest[0])));
      return 0;
    }
    default: die(USAGE);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

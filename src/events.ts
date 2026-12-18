import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunEvent, RunEventBody } from "./types.ts";

type Listener = (e: RunEvent) => void;

/** One run's event stream: typed emit, in-memory history, subscribers, and events.jsonl on disk. */
export class RunLog {
  readonly history: RunEvent[] = [];
  private listeners = new Set<Listener>();

  constructor(readonly runId: string, readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  emit(body: RunEventBody): RunEvent {
    const e = { ...body, runId: this.runId, ts: new Date().toISOString() } as RunEvent;
    this.history.push(e);
    appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify(e) + "\n");
    for (const l of [...this.listeners]) {
      try { l(e); } catch { /* a broken subscriber must not break the run */ }
    }
    return e;
  }

  /** Calls `fn` for every later event. Returns the unsubscribe function. */
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** True once run_done or run_failed was emitted. */
  get ended(): boolean {
    return this.history.some(isTerminal);
  }

  /** Append a line to a JSONL file in the run dir. */
  appendJsonl(file: string, obj: unknown): void {
    appendFileSync(join(this.dir, file), JSON.stringify(obj) + "\n");
  }
}

export function isTerminal(e: RunEvent): boolean {
  return e.type === "run_done" || e.type === "run_failed";
}

/** Reads events.jsonl of a finished run, skipping unparsable lines. */
export function readEvents(dir: string): RunEvent[] {
  const f = join(dir, "events.jsonl");
  if (!existsSync(f)) return [];
  const out: RunEvent[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn last line of a killed run */ }
  }
  return out;
}

/** A run id looks like 20261218-101530-diabetes: no separators, no dots at the start. */
export function isSafeRunId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(id) && !id.includes("..");
}

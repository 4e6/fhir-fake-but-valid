import { join } from "node:path";
import { z } from "zod";
import { config, ROOT } from "./config.ts";
import { completeJson } from "./llm/index.ts";
import { badPaletteKeys, dropBadKeys, type Scenario, type Sketch } from "./scenarios.ts";
import type { LlmBackend } from "./types.ts";

const MAX_TRIES = 4;

let plannerPrompt: string | undefined;
async function systemPrompt(): Promise<string> {
  return (plannerPrompt ??= await Bun.file(join(ROOT, "prompts/planner.md")).text());
}

function paletteText(s: Scenario): string {
  return s.palette.map((p) => `- key ${p.key} | code ${p.code} | ${p.display}${p.unit ? ` | unit ${p.unit.code}` : ""}`).join("\n");
}

function askText(s: Scenario, count: number, first: number, total: number, used: string[], note: string): string {
  const to = first + count - 1;
  return [
    `Cohort description (whole cohort of ${total} patients):`,
    s.text.replace(/^N /, `${total} `),
    `\nPalette (${s.config.name}):\n${paletteText(s)}`,
    `\nPlan exactly ${count} patients now: patients ${first} to ${to} of ${total}. Percentages in the description apply to all ${total}.`,
    used.length ? `Names already used (do not reuse): ${used.join("; ")}` : "",
    note,
  ].filter(Boolean).join("\n");
}

/** Final ids and record numbers; `offset` patients come before this chunk. */
function finish(chunk: Sketch[], offset: number, n: number): Sketch[] {
  return chunk.map((sk, i) => ({
    ...sk,
    id: `p${String(offset + i + 1).padStart(Math.max(2, String(n).length), "0")}`,
    // Record numbers come from here: patients are drafted separately, so the LLM can't keep them unique. Chile has the RUN.
    ...("run" in sk ? {} : { mrn: `MRN-${String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1e8).padStart(8, "0")}` }),
  }));
}

export async function* planPatients(backend: LlmBackend, scenario: Scenario, n: number): AsyncGenerator<Sketch[]> {
  const size = n > 15 ? config.planChunk : n;
  const used: string[] = [];
  let done = 0;
  while (done < n) {
    const count = Math.min(size, n - done);
    const out = finish(await planChunk(backend, scenario, count, done + 1, n, used), done, n);
    for (const sk of out) used.push(`${sk.given} ${sk.family}`);
    done += out.length;
    yield out;
  }
}

/**
 * Plans all chunks at once and yields them as they finish. Chunks can't see each other, so each gets its own surname
 * initials and keeps the cohort's percentages by itself. If a chunk fails, the others still arrive before it throws.
 */
export async function* planPatientsParallel(backend: LlmBackend, scenario: Scenario, n: number): AsyncGenerator<Sketch[]> {
  const size = n <= 30 ? 5 : config.planChunk;
  const chunks = Math.ceil(n / size);
  const letters = [..."ABCDEFGHILMNOPRSTV"];
  const per = Math.max(1, Math.floor(letters.length / chunks));
  const pending = new Map<number, Promise<{ c: number; out?: Sketch[]; error?: unknown }>>();
  for (let c = 0; c < chunks; c++) {
    const initials = letters.slice((c * per) % letters.length, (c * per) % letters.length + per);
    const brief = chunks === 1 ? "" : `Other batches are planned at the same time and can't see yours. To avoid repeats, use family names that start with ${initials.join(", ")}. Make this batch match the description's percentages by itself.`;
    const offset = c * size;
    pending.set(c, planChunk(backend, scenario, Math.min(size, n - offset), offset + 1, n, [], brief)
      .then((got) => ({ c, out: finish(got, offset, n) }), (error) => ({ c, error })));
  }
  let failure: unknown;
  while (pending.size) {
    const r = await Promise.race(pending.values());
    pending.delete(r.c);
    if (r.out) yield r.out; else failure ??= r.error;
  }
  if (failure) throw failure;
}

async function planChunk(backend: LlmBackend, scenario: Scenario, count: number, first: number, total: number, used: string[], brief = ""): Promise<Sketch[]> {
  const jsonSchema = z.toJSONSchema(scenario.sketchListSchema as z.ZodType);
  const system = await systemPrompt();
  const got: Sketch[] = [];
  let reasked = false;
  let note = "";
  let lastErr = "";
  for (let attempt = 0; attempt < MAX_TRIES && got.length < count; attempt++) {
    const need = count - got.length;
    const taken = [...used, ...got.map((g) => `${g.given} ${g.family}`)];
    const raw = await completeJson(backend, {
      role: "planner", system, jsonSchema, maxTokens: config.maxTokens,
      user: askText(scenario, need, first + got.length, total, taken, [brief, note].filter(Boolean).join("\n")),
    });
    const parsed = scenario.sketchListSchema.safeParse(raw);
    if (!parsed.success) {
      lastErr = parsed.error.message.slice(0, 300);
      note = `Your previous answer did not match the schema (${lastErr}). Follow the schema exactly.`;
      continue;
    }
    note = "";
    const clean: Sketch[] = [];
    const dirty: Sketch[] = [];
    for (const sk of parsed.data.patients) (badPaletteKeys(scenario, sk).length ? dirty : clean).push(sk);
    got.push(...clean);
    if (dirty.length && !reasked) {
      reasked = true;
      const bad = [...new Set(dirty.flatMap((d) => badPaletteKeys(scenario, d)))];
      note = `Your previous answer used palette keys or codes that do not exist: ${bad.join(", ")}. Use only the palette listed above.`;
    } else if (dirty.length) {
      // Second time: drop the unknown conditions/labs. A bad Chilean code can't be dropped, so that patient is discarded.
      got.push(...dirty.map((d) => dropBadKeys(scenario, d)).filter((d) => badPaletteKeys(scenario, d).length === 0));
    }
  }
  if (got.length < count) throw new Error(`Planner returned only ${got.length} of ${count} patients after ${MAX_TRIES} tries${lastErr ? `: ${lastErr}` : ""}`);
  return got.slice(0, count);
}

// The only process of the `sandbox` container: runs LLM-written code for the app, which talks to it over a unix socket.
// Docker takes away the network, writable disk, secrets and capabilities (compose.yaml); this adds a user per job, so a
// job can't reach this process, its socket or another job, and kills whatever a job leaves behind.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SandboxJob, SandboxResult } from "./sandbox.ts";

const SOCKET = process.env.SANDBOX_SOCKET ?? "/sandbox/run.sock";
const JOBS = "/jobs"; // a small tmpfs, writable only for root
const free = [2001, 2002, 2003, 2004]; // job users; more jobs than these wait
const waiting: ((uid: number) => void)[] = [];
const take = () => new Promise<number>((r) => { const uid = free.pop(); if (uid) r(uid); else waiting.push(r); });
const give = (uid: number) => { const next = waiting.shift(); if (next) next(uid); else free.push(uid); };

const as = (uid: number, ...argv: string[]) => ["/usr/bin/setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--bounding-set=-all", ...argv];
const MAX_OUTPUT = 32 * 1024 * 1024; // 500 patients are about 10 MB
/** At most this many processes and threads per job (Bun itself needs 20 or more, depending on the CPUs). 4 jobs stay well under pids_limit in
 *  compose.yaml, so one job can't take the room of the others. */
const limited = (uid: number, ...argv: string[]) => ["/usr/bin/prlimit", "--nproc=128:128", "--core=0:0", ...as(uid, ...argv)];
const pidsOf = (uid: number): number[] => readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => {
  try { return new RegExp(`^Uid:\\s+${uid}\\s`, "m").test(readFileSync(`/proc/${p}/status`, "utf8")); } catch { return false; } // gone meanwhile
}).map(Number);
/** Kills every process of a job's user. From this process, never through a helper with the job's user: the job could stop
 *  the helper first. Repeated, because a process can fork while it's being killed. */
const killAll = async (uid: number) => {
  // One empty scan isn't proof: a process that keeps forking can move to a new pid while /proc is being read.
  for (let i = 0, empty = 0; i < 400; i++) {
    const pids = pidsOf(uid);
    empty = pids.length ? 0 : empty + 1;
    if (empty === 5) return;
    if (empty) { await Bun.sleep(1); continue; }
    for (const p of pids) try { process.kill(p, "SIGKILL"); } catch { /* gone meanwhile */ }
    await Bun.sleep(5);
  }
  giveUp(uid, "processes survived");
};
/** Better no sandbox than one shared with a job that won't die. Docker starts a clean one. */
const giveUp = (uid: number, why: string) => { console.error(`cleaning up user ${uid} failed (${why}); restarting`); process.exit(1); };

async function run({ files, entry, stdin, timeoutMs }: SandboxJob, signal: AbortSignal): Promise<SandboxResult> {
  const names = Object.keys(files);
  if (!names.includes(entry) || names.some((n) => !/^[\w-]+\.mjs$/.test(n))) throw new Error("bad file name");
  const uid = await take();
  let timedOut = false;
  let stopping: Promise<void> | undefined; // must end before this user is reused, or it would kill the next job
  const dir = join(JOBS, crypto.randomUUID());
  try {
    if (signal.aborted) throw new Error("nobody is waiting for this job any more");
    mkdirSync(dir, { mode: 0o755 });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: 0o644 });
    const proc = Bun.spawn(limited(uid, process.execPath, "run", "--no-install", join(dir, entry)), { cwd: dir, env: {}, stdout: "pipe", stderr: "pipe", stdin: new Blob([JSON.stringify(stdin)]) });
    // Also the process itself: until setpriv has switched, it isn't the job's user yet.
    const stop = () => { proc.kill("SIGKILL"); stopping ??= killAll(uid); };
    let size = 0;
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const chunks: Uint8Array[] = [];
      for await (const c of stream) {
        if ((size += c.byteLength) > MAX_OUTPUT) { stop(); break; }
        chunks.push(c);
      }
      return Buffer.concat(chunks).toString("utf8");
    };
    const output = Promise.all([read(proc.stdout), read(proc.stderr)]);
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const exit = await proc.exited;
    clearTimeout(timer);
    await killAll(uid); // also closes the output that a leftover process might hold open
    const [stdout, stderr] = await output;
    if (size > MAX_OUTPUT) return { stdout: "", stderr: `It printed more than ${MAX_OUTPUT / 1024 / 1024} MB`, exit: 1, timedOut: false, timeoutMs };
    return { stdout, stderr, exit, timedOut, timeoutMs };
  } finally {
    await stopping;
    await killAll(uid);
    rmSync(dir, { recursive: true, force: true });
    give(uid);
  }
}

if (existsSync(SOCKET)) unlinkSync(SOCKET); // left by a previous container
Bun.serve({
  unix: SOCKET,
  maxRequestBodySize: 256 * 1024 * 1024,
  async fetch(req, server) {
    server.timeout(req, 0); // a job may stay silent for minutes
    if (new URL(req.url).pathname !== "/run") return new Response("ok");
    try { return Response.json(await run((await req.json()) as SandboxJob, req.signal)); }
    catch (e) { return new Response((e as Error).message, { status: 500 }); }
  },
});
chmodSync(SOCKET, 0o660); // root and the app's group; job users are in neither
console.log("sandbox ready");

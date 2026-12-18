// The only process of the `sandbox` container: runs LLM-written code for the app, which talks to it over a unix socket.
// Docker takes away the network, writable disk, secrets and capabilities (compose.yaml); this adds a user per job, so a
// job can't reach this process, its socket or another job, and kills whatever a job leaves behind.
import { chmodSync, existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SandboxJob, SandboxResult } from "./sandbox.ts";

const SOCKET = process.env.SANDBOX_SOCKET ?? "/sandbox/run.sock";
const JOBS = "/jobs"; // a small tmpfs, writable only for root
const free = [2001, 2002, 2003, 2004]; // job users; more jobs than these wait
const waiting: ((uid: number) => void)[] = [];
const take = () => new Promise<number>((r) => { const uid = free.pop(); if (uid) r(uid); else waiting.push(r); });
const give = (uid: number) => { const next = waiting.shift(); if (next) next(uid); else free.push(uid); };

const as = (uid: number, ...argv: string[]) => ["/usr/bin/setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--bounding-set=-all", ...argv];
/** At most this many processes and threads per job (Bun itself needs 20 or more, depending on the CPUs). 4 jobs stay well under pids_limit in
 *  compose.yaml, so there is always room to start the cleanup. The cleanup's own commands don't get this limit. */
const limited = (uid: number, ...argv: string[]) => ["/usr/bin/prlimit", "--nproc=128:128", "--core=0:0", ...as(uid, ...argv)];
/** Kills every process of a job's user. Signals sent by that user reach only its own processes. */
const killAll = (uid: number) => killLoop(uid).catch((e) => giveUp(uid, (e as Error).message));
const killLoop = async (uid: number) => {
  // `kill -1` spares the sender, and a process can fork while it's being killed: repeat until none is left.
  for (let i = 0; i < 50; i++) {
    Bun.spawnSync(as(uid, "/bin/sh", "-c", "kill -9 -1"), { env: {}, stdout: "ignore", stderr: "ignore" });
    const left = Bun.spawnSync(["/bin/sh", "-c", `cat /proc/[0-9]*/status 2>/dev/null | grep -c "^Uid:.${uid}."`], { env: {} }).stdout.toString().trim();
    if (left === "0") return;
    await Bun.sleep(20);
  }
  giveUp(uid, "processes survived");
};
/** Better no sandbox than one shared with a job that won't die. Docker starts a clean one. */
const giveUp = (uid: number, why: string) => { console.error(`cleaning up user ${uid} failed (${why}); restarting`); process.exit(1); };

async function run({ files, entry, stdin, timeoutMs }: SandboxJob): Promise<SandboxResult> {
  const names = Object.keys(files);
  if (!names.includes(entry) || names.some((n) => !/^[\w-]+\.mjs$/.test(n))) throw new Error("bad file name");
  const uid = await take();
  let timedOut = false;
  let stopping: Promise<void> | undefined; // must end before this user is reused, or it would kill the next job
  const dir = join(JOBS, crypto.randomUUID());
  try {
    mkdirSync(dir, { mode: 0o755 });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: 0o644 });
    const proc = Bun.spawn(limited(uid, process.execPath, "run", "--no-install", join(dir, entry)), { cwd: dir, env: {}, stdout: "pipe", stderr: "pipe", stdin: new Blob([JSON.stringify(stdin)]) });
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const timer = setTimeout(() => { timedOut = true; stopping = killAll(uid); }, timeoutMs);
    const exit = await proc.exited;
    clearTimeout(timer);
    await killAll(uid); // also closes the output that a leftover process might hold open
    const [stdout, stderr] = await output;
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
    try { return Response.json(await run((await req.json()) as SandboxJob)); }
    catch (e) { return new Response((e as Error).message, { status: 500 }); }
  },
});
chmodSync(SOCKET, 0o660); // root and the app's group; job users are in neither
console.log("sandbox ready");

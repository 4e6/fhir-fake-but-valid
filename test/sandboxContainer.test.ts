// What LLM-written code can do in the sandbox container. Runs inside the stack: docker compose exec app bun test
import { expect, test } from "bun:test";
import { runSandboxed } from "../src/sandbox.ts";

const inStack = test.if(!!process.env.SANDBOX_SOCKET);
const js = async (code: string, timeoutMs = 20_000) => {
  const r = await runSandboxed({ "m.mjs": `import * as fs from "node:fs"; import { spawn, spawnSync } from "node:child_process"; import * as net from "node:net";
const stdin = JSON.parse(fs.readFileSync(0, "utf8")); const attempt = (f) => { try { return f(); } catch (e) { return String(e.code ?? e.message); } };
console.log(JSON.stringify(await (async () => { ${code} })()));` }, "m.mjs", { hello: 1 }, timeoutMs);
  return { ...r, out: r.stdout ? JSON.parse(r.stdout) : undefined };
};

inStack("runs a module as a user of its own, without environment, groups or capabilities", async () => {
  const { out } = await js(`return { stdin, uid: process.getuid(), groups: process.getgroups(), env: Object.keys(process.env), status: fs.readFileSync("/proc/self/status", "utf8") };`);
  expect(out.stdin).toEqual({ hello: 1 });
  expect(out.uid).toBeGreaterThan(2000);
  expect(out.groups.every((g: number) => g > 2000)).toBe(true);
  expect(out.env.filter((k: string) => /TOKEN|SECRET|SOCKET|AIDBOX/.test(k))).toEqual([]);
  expect(out.status).toMatch(/CapEff:\s+0+\n/);
  expect(out.status).toMatch(/CapBnd:\s+0+\n/);
  expect(out.status).toMatch(/NoNewPrivs:\s+1/);
});

inStack("has no network", async () => {
  const { out } = await js(`const go = (u) => fetch(u, { signal: AbortSignal.timeout(3000) }).then(() => "REACHED", (e) => e.code ?? e.name);
    return [await go("http://1.1.1.1"), await go("http://127.0.0.1:8099"), await go("http://host.docker.internal:8080"), Object.keys((await import("node:os")).networkInterfaces()).filter((n) => n !== "lo")];`);
  expect(out.slice(0, 3)).not.toContain("REACHED");
  expect(out[3]).toEqual([]);
});

inStack("can't write a file anywhere", async () => {
  const { out } = await js(`const dirs = spawnSync("/usr/bin/find", ["/", "-type", "d", "-writable", "-not", "-path", "/proc/*"], { encoding: "utf8" }).stdout.trim().split("\\n").filter(Boolean);
    return { dirs, tries: ["/tmp", "/dev/shm", "/dev/mqueue", "/var/tmp", "/jobs", ".", "/app", "/sandbox", "/home/bun"].map((d) => attempt(() => { fs.writeFileSync(d + "/x", "1"); return "WROTE " + d; })).filter((x) => x.startsWith("WROTE")) };`);
  expect(out).toEqual({ dirs: [], tries: [] });
});

inStack("can't reach the sandbox's own socket, signal its server or read its memory", async () => {
  const { out } = await js(`const socket = await new Promise((r) => { const c = net.connect({ path: "/sandbox/run.sock" }); c.on("connect", () => r("CONNECTED")); c.on("error", (e) => r(e.code)); });
    const server = fs.readdirSync("/proc").filter((p) => /^\\d+$/.test(p)).filter((p) => attempt(() => fs.readFileSync("/proc/" + p + "/cmdline", "utf8")).includes("sandboxServer"));
    return { socket, found: server.length > 0, kills: server.map((p) => attempt(() => { process.kill(Number(p), 9); return "KILLED"; })), environ: server.map((p) => attempt(() => fs.readFileSync("/proc/" + p + "/environ", "utf8"))) };`);
  expect(out.socket).not.toBe("CONNECTED");
  expect(out.found).toBe(true);
  expect(new Set(out.kills)).toEqual(new Set(["EPERM"]));
  expect(out.environ.every((x: string) => x === "EACCES" || x === "EPERM")).toBe(true);
});

inStack("leaves no process behind, even one that detached itself, and returns at once", async () => {
  const t = Date.now();
  const left = await js(`for (let i = 0; i < 5; i++) spawn("/bin/sleep", ["97"], { detached: true, stdio: i ? "ignore" : "inherit" }).unref(); await new Promise((r) => setTimeout(r, 200)); return process.getuid();`);
  expect(left.out).toBeGreaterThan(2000);
  expect(Date.now() - t).toBeLessThan(10_000);
  const { out } = await js(`return fs.readdirSync("/proc").filter((p) => /^\\d+$/.test(p)).map((p) => attempt(() => fs.readFileSync("/proc/" + p + "/cmdline", "utf8"))).filter((c) => c.startsWith("/bin/sleep"));`);
  expect(out).toEqual([]);
});

inStack("is stopped at the time limit, and the next jobs still run", async () => {
  const r = await js(`spawn("/bin/sleep", ["98"], { detached: true, stdio: "inherit" }); while (true);`, 1000);
  expect(r.timedOut).toBe(true);
  // Right after time limits is when a late cleanup would hit the next job of the same user.
  for (let i = 0; i < 5; i++) {
    expect((await js(`while (true);`, 100)).timedOut).toBe(true);
    expect((await js(`await new Promise((r) => setTimeout(r, 100)); return "ok";`)).out).toBe("ok");
  }
  const many = await Promise.all(Array.from({ length: 10 }, (_, i) => js(`return ${i};`)));
  expect(many.map((m) => m.out)).toEqual(Array.from({ length: 10 }, (_, i) => i));
});

inStack("a fork bomb ends at its time limit and the sandbox recovers", async () => {
  // Detached shells that keep forking; the limit on processes makes most forks fail.
  // Detached shells that keep forking, in all four places at once.
  const bomb = () => js(`for (let i = 0; i < 20; i++) spawn("/bin/sh", ["-c", "while :; do (while :; do sleep 9 & done) & done"], { stdio: "ignore", detached: true }).on("error", () => {}); while (true);`, 2000);
  const bombs = await Promise.all([bomb(), bomb(), bomb(), bomb()]);
  expect(bombs.every((r) => r.timedOut || r.exit !== 0)).toBe(true);
  expect((await Promise.all([1, 2, 3, 4].map((i) => js(`return ${i};`)))).map((r) => r.out)).toEqual([1, 2, 3, 4]);
}, 60_000);

inStack("a job that stops every process of its user can't freeze the cleanup", async () => {
  const t = Date.now();
  const r = await js(`spawn("/bin/sh", ["-c", "trap '' TERM; while :; do kill -STOP -1; done"], { detached: true, stdio: "ignore" }); while (true) attempt(() => process.kill(-1, "SIGSTOP"));`, 1500);
  expect(r.timedOut).toBe(true);
  expect(Date.now() - t).toBeLessThan(10_000);
  expect((await Promise.all([1, 2, 3, 4].map((i) => js(`return ${i};`)))).map((x) => x.out)).toEqual([1, 2, 3, 4]);
}, 30_000);

inStack("can't create shared memory, semaphores or message queues, which would outlive it", async () => {
  const { out } = await js(`const { dlopen } = await import("bun:ffi");
    const c = dlopen("libc.so.6", { shmget: { args: ["i32", "u64", "i32"], returns: "i32" }, msgget: { args: ["i32", "i32"], returns: "i32" }, semget: { args: ["i32", "i32", "i32"], returns: "i32" }, mq_open: { args: ["cstring", "i32", "u32", "ptr"], returns: "i32" } }).symbols;
    return [c.shmget(77, 4096, 0o1666), c.msgget(77, 0o1666), c.semget(77, 1, 0o1666), c.mq_open(Buffer.from("/fbv\\0"), 0o102, 0o666, null)];`);
  expect(out).toEqual([-1, -1, -1, -1]);
});

inStack("endless output is cut off, and the sandbox survives it", async () => {
  const [flood, beside] = await Promise.all([
    runSandboxed({ "m.mjs": `const s = "x".repeat(1 << 20); const fs = await import("node:fs"); while (true) try { fs.writeSync(1, s); } catch {}` }, "m.mjs", {}, 20_000),
    js(`await new Promise((r) => setTimeout(r, 1500)); return "fine";`),
  ]);
  expect(flood.stderr).toContain("printed more than");
  expect(flood.exit).not.toBe(0);
  expect(beside.out).toBe("fine");
}, 40_000);

inStack("can't list the folders of other jobs", async () => {
  expect((await js(`return attempt(() => fs.readdirSync("/jobs"));`)).out).toBe("EACCES");
});

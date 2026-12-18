// Runs LLM-written code in a child process. Shared by the builder and the population writer.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { config } from "./config.ts";

export interface SandboxResult { stdout: string; stderr: string; exit: number | null; timedOut: boolean; timeoutMs: number }

/**
 * Runs `entry` (one of `files`, written to a fresh folder) with `stdin` as JSON. Protections: own process, no
 * environment, a time limit, and on macOS no network, no writes and no reads from the home folder (except the Bun
 * binary, in case it's installed there). Elsewhere there is no such sandbox.
 */
export async function runSandboxed(files: Record<string, string>, entry: string, stdin: unknown, timeoutMs = config.builderTimeoutMs): Promise<SandboxResult> {
  const dir = mkdtempSync(join(tmpdir(), "fbv-builder-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const bun = process.execPath;
    const argv = [bun, "run", "--no-install", join(dir, entry)];
    if (process.platform === "darwin") {
      const q = (p: string) => JSON.stringify(resolve(p));
      argv.unshift("/usr/bin/sandbox-exec", "-p", [
        // No forking either: a grandchild would survive the time limit and keep stdout open.
        "(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)",
        `(deny file-read-data (subpath ${q(homedir())}))(allow file-read-data (subpath ${q(dirname(bun))}))`,
        `(deny process-exec)(allow process-exec (literal ${q(bun)}))`,
      ].join(""));
    }
    const proc = Bun.spawn(argv, { cwd: dir, env: {}, stdout: "pipe", stderr: "pipe", stdin: new Blob([JSON.stringify(stdin)]) });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, timeoutMs);
    const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    return { stdout, stderr, exit, timedOut, timeoutMs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What went wrong when the child gave no usable output. */
export const sandboxFailure = (r: SandboxResult, what = "module") =>
  r.timedOut ? `The ${what} didn't finish within ${r.timeoutMs / 1000}s` : `The ${what} crashed (exit ${r.exit}): ${r.stderr.trim().slice(0, 500)}`;

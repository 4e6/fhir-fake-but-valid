import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { config, ROOT } from "./config.ts";
import { isSafeRunId, isTerminal, readEvents, type RunLog } from "./events.ts";
import { GENERATOR_MODES, maxPatients } from "./types.ts";
import { checkConnections, type Connection } from "./connections.ts";
import * as realIgs from "./igs.ts";
import { defaultDeps, startRun, type Deps, type StartOpts } from "./pipeline.ts";
import type { RunEvent } from "./types.ts";
import type { McpApi } from "./mcp.ts";
import { errorReport } from "./errorReport.ts";

export interface ServerOpts {
  port?: number;
  deps?: Deps;
  runsDir?: string;
  /** Tests only. */
  connections?: () => Promise<Connection[]>;
  igs?: Pick<typeof realIgs, "listIgs" | "startLoad" | "startUpload" | "startCreate" | "startPrepare"> & { readIg?: typeof realIgs.readIg };
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/** For an agent that is told "add the MCP server at this address" and looks around. */
const llmsTxt = (origin: string) => `# Fake but Valid

> Makes synthetic FHIR patients that pass an implementation guide's validator. It runs on this computer and has an MCP server, so your agent can load IGs, write and run patient generators, and analyze the results.

## Connect over MCP

- Address: ${origin}/mcp
- Transport: Streamable HTTP, POST only, no sessions
- Authentication: none (it accepts local connections only)
- Claude Code: \`claude mcp add --transport http fake-but-valid ${origin}/mcp\`
- Clients with a JSON file, usually: \`{"mcpServers": {"fake-but-valid": {"type": "http", "url": "${origin}/mcp"}}}\`

The tools may only appear after the client reconnects or a new session starts. Then call list_igs first.

## For people

- [Web page](${origin}/): start runs and watch them, including the ones your agent starts
`;

export function createServer(opts: ServerOpts = {}) {
  const runsDir = opts.runsDir ?? config.runsDir;
  const live = new Map<string, RunLog>(); // runs started by this process
  let active: string | undefined;
  let latest: string | undefined;
  const igs = opts.igs ?? realIgs;
  let igJob: string | undefined; // the IG being loaded, written or prepared
  const enc = new TextEncoder();

  const getDeps = async () => opts.deps ?? (await defaultDeps());
  // Checks are shared between open pages and repeated at most every 10 s.
  const check = opts.connections ?? (() => checkConnections(runsDir));
  let checked: { at: number; result: Promise<Connection[]> } | undefined;
  const connections = () => {
    if (!checked || Date.now() - checked.at > 10_000) checked = { at: Date.now(), result: check() };
    return checked.result;
  };

  function sameOrigin(req: Request, server: { port?: number }): boolean {
    const origin = req.headers.get("origin");
    if (origin === null) return true; // curl and scripts; browsers always send Origin on cross-site POSTs
    return origin === `http://127.0.0.1:${server.port}` || origin === `http://localhost:${server.port}`;
  }

  /** Runs and IG jobs take turns: both use the one validator, and loading an IG changes it. */
  const busyInfo = () => active ? { error: "A run is active; wait until it ends.", runId: active }
    : igJob ? { error: "An IG is being prepared; wait until that's done.", igId: igJob } : undefined;
  const busy = () => { const b = busyInfo(); return b ? json(b, 409) : undefined; };

  /** Starts an IG job unless something else is using the validator; used by the page's routes and the MCP tools. */
  function beginIg(begin: () => realIgs.Job): { id: string } | { error: string; status: number } {
    const no = busyInfo();
    if (no) return { error: no.error, status: 409 };
    try {
      const job = begin();
      const id = (igJob = job.record.id);
      job.done.then(() => {}, () => {}).finally(() => { if (igJob === id) igJob = undefined; });
      return { id };
    } catch (e) {
      if (e instanceof realIgs.BadRequest) return { error: e.message, status: 400 };
      throw e;
    }
  }
  function startIgJob(begin: () => realIgs.Job): Response {
    const r = beginIg(begin);
    return "error" in r ? json({ error: r.error, ...(r.status === 409 ? busyInfo() : {}) }, r.status) : json({ id: r.id }, 202);
  }

  /** Starts a run and records it as the active one. The caller has checked that nothing is busy. */
  function beginRun(o: Omit<StartOpts, "runsDir">) {
    const run = startRun({ ...o, runsDir: opts.runsDir });
    active = latest = run.runId;
    live.set(run.runId, run.log);
    run.done.then(() => {}, () => {}).finally(() => { if (active === run.runId) active = undefined; });
    return run;
  }

  const mcpApi: McpApi = { deps: getDeps, runsDir, igs: { readIg: realIgs.readIg, ...igs }, busy: busyInfo, beginRun, beginIg, scenarios: async () => (await getDeps()).listScenarios() };

  function listRuns() {
    if (!existsSync(runsDir)) return [];
    return readdirSync(runsDir)
      .filter((d) => isSafeRunId(d) && statSync(join(runsDir, d)).isDirectory())
      .sort().reverse()
      .map((id) => {
        let summary: unknown = null;
        try { summary = JSON.parse(readFileSync(join(runsDir, id, "summary.json"), "utf8")); } catch { /* run still starting or killed */ }
        return { id, summary };
      });
  }

  function sse(req: Request, history: RunEvent[], log?: RunLog): Response {
    let cleanup = () => {};
    const stream = new ReadableStream({
      start(ctrl) {
        const send = (s: string) => { try { ctrl.enqueue(enc.encode(s)); } catch { cleanup(); } };
        let closed = false;
        const close = () => { if (!closed) { closed = true; cleanup(); try { ctrl.close(); } catch { /* already closed */ } } };
        const sendEvent = (e: RunEvent) => { send(`data: ${JSON.stringify(e)}\n\n`); if (isTerminal(e)) close(); };
        let unsub = () => {};
        let timer: ReturnType<typeof setInterval> | undefined;
        cleanup = () => { unsub(); if (timer) clearInterval(timer); };
        send("retry: 3000\n\n");
        // Subscribe first, then replay, so nothing falls between; dedupe by history length.
        const seen = history.length;
        const buffered: RunEvent[] = [];
        let replaying = true;
        if (log && !log.ended) {
          unsub = log.subscribe((e) => { if (replaying) buffered.push(e); else sendEvent(e); });
          timer = setInterval(() => send(": keep-alive\n\n"), 10_000);
        }
        for (const e of history.slice(0, seen)) { sendEvent(e); if (closed) return; }
        replaying = false;
        for (const e of buffered) { sendEvent(e); if (closed) return; }
        if (!log || log.ended) close();
        req.signal.addEventListener("abort", close);
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  }

  const server = Bun.serve({
    hostname: config.bindHost,
    port: opts.port ?? config.port,
    maxRequestBodySize: 64 * 1024 * 1024, // an uploaded IG package
    idleTimeout: 120, // seconds; SSE also gets keep-alive comments every 10 s
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;
      const host = req.headers.get("host");
      if (host !== `127.0.0.1:${srv.port}` && host !== `localhost:${srv.port}`) return json({ error: "bad host" }, 403);

      // People hand their agent the page's address, so "/" speaks MCP too: every POST, and the event-stream GET some clients try.
      const accept = req.headers.get("accept") ?? "";
      const mcp = path === "/mcp" || (path === "/" && (req.method === "POST" || (req.method === "GET" && accept.includes("text/event-stream") && !accept.includes("text/html"))));

      if (req.method === "GET" && path === "/llms.txt") {
        return new Response(llmsTxt(url.origin), { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      if (!mcp && req.method === "GET" && (path === "/" || path === "/index.html")) {
        return new Response(Bun.file(join(ROOT, "public", "index.html")), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (req.method === "GET" && path === "/api/connections") return json(await connections());
      if (req.method === "GET" && path === "/api/scenarios") {
        try { return json(await (await getDeps()).listScenarios()); }
        catch (e) { return json({ error: String(e) }, 500); }
      }
      if (req.method === "GET" && path === "/api/runs") return json({ active: active ?? null, latest: latest ?? null, runs: listRuns() });

      if (req.method === "POST" && path === "/api/runs") {
        if (!sameOrigin(req, srv)) return json({ error: "cross-origin request refused" }, 403);
        const no = busy();
        if (no) return no;
        let body: any;
        try { body = await req.json(); } catch { return json({ error: "body must be JSON" }, 400); }
        const n = Number(body?.n);
        const k = body?.k === undefined ? undefined : Number(body.k);
        const mode = body?.mode ?? "guided";
        if (!GENERATOR_MODES.includes(mode)) return json({ error: `mode must be one of ${GENERATOR_MODES.join(", ")}` }, 400);
        if (!Number.isInteger(n) || n < 1 || n > maxPatients(mode)) return json({ error: `n must be an integer from 1 to ${maxPatients(mode)}` }, 400);
        if (k !== undefined && (!Number.isInteger(k) || k < 1 || k > 32)) return json({ error: "k must be an integer from 1 to 32" }, 400);
        const deps = await getDeps();
        const names = (await deps.listScenarios()).map((s) => s.name);
        if (typeof body?.scenario !== "string" || !names.includes(body.scenario)) return json({ error: `unknown scenario; available: ${names.join(", ")}` }, 400);
        const late = busy(); // re-check after awaits
        if (late) return late;
        const run = beginRun({ scenario: body.scenario, n, k, mode, deps });
        return json({ runId: run.runId }, 201);
      }

      if (mcp) {
        // The user's agent talks to us here. Same checks as the page's POSTs: a web page must not be able to drive it.
        if (!sameOrigin(req, srv)) return json({ error: "cross-origin request refused" }, 403);
        if (req.method !== "POST") return new Response("This server is stateless: send POST requests", { status: 405, headers: { allow: "POST" } });
        srv.timeout(req, 0); // run_generator waits for a run
        try { return await (await import("./mcp.ts")).handleMcp(req, mcpApi); }
        catch (e) { return json({ error: `The MCP part could not start: ${e instanceof Error ? e.message : e}` }, 500); }
      }

      if (req.method === "GET" && path === "/api/igs") return json({ job: igJob ?? null, igs: igs.listIgs() });
      if (req.method === "POST" && path === "/api/igs/upload") {
        if (!sameOrigin(req, srv)) return json({ error: "cross-origin request refused" }, 403);
        const bytes = new Uint8Array(await req.arrayBuffer());
        return startIgJob(() => igs.startUpload(url.searchParams.get("name") ?? "ig", bytes));
      }
      const ip = path.match(/^\/api\/igs(?:\/([a-z0-9-]+)\/prepare)?$/);
      if (req.method === "POST" && ip) {
        if (!sameOrigin(req, srv)) return json({ error: "cross-origin request refused" }, 403);
        let body: any;
        try { body = await req.json(); } catch { return json({ error: "body must be JSON" }, 400); }
        if (ip[1]) return startIgJob(() => igs.startPrepare(ip[1]!, body?.profiles, body?.population));
        if (typeof body?.package === "string") return startIgJob(() => igs.startLoad(body.package));
        if (typeof body?.description === "string") return startIgJob(() => igs.startCreate(body.description));
        return json({ error: "send a package or a description" }, 400);
      }

      // What the validator found in a run's drafts, grouped for people.
      const er = path.match(/^\/api\/runs\/([^/]+)\/errors$/);
      if (req.method === "GET" && er) {
        if (!isSafeRunId(er[1]!)) return json({ error: "bad run id" }, 400);
        const dir = join(runsDir, er[1]!);
        if (!existsSync(dir)) return json({ error: "no such run" }, 404);
        return json(errorReport(dir));
      }

      // Code mode: the newest version of the generator the LLM wrote, as plain text.
      const g = path.match(/^\/api\/runs\/([^/]+)\/builder$/);
      if (req.method === "GET" && g) {
        if (!isSafeRunId(g[1]!)) return json({ error: "bad run id" }, 400);
        const dir = join(runsDir, g[1]!);
        const newest = existsSync(dir) ? readdirSync(dir).filter((f) => /^builder\.v\d+\.mjs$/.test(f)).sort().pop() : undefined;
        if (!newest) return json({ error: "this run has no generator" }, 404);
        return new Response(Bun.file(join(dir, newest)), { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } });
      }

      const m = path.match(/^\/api\/runs\/([^/]+)\/events$/);
      if (req.method === "GET" && m) {
        let id: string;
        try { id = decodeURIComponent(m[1]!); } catch { return json({ error: "bad run id" }, 400); }
        if (!isSafeRunId(id)) return json({ error: "bad run id" }, 400);
        const log = live.get(id);
        if (log) return sse(req, [...log.history], log);
        const dir = resolve(runsDir, id);
        if (!dir.startsWith(resolve(runsDir) + "/") || !existsSync(join(dir, "events.jsonl"))) return json({ error: "run not found" }, 404);
        return sse(req, readEvents(dir));
      }
      return json({ error: "not found" }, 404);
    },
  });
  return server;
}

if (import.meta.main) {
  realIgs.closeInterrupted();
  const s = createServer();
  console.log(`Fake but Valid: http://127.0.0.1:${s.port}`);
}

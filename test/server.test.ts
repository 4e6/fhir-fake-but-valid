import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server.ts";
import { makeDeps } from "./fakes.ts";

const runsDir = mkdtempSync(join(tmpdir(), "fbv-srv-"));
let server: ReturnType<typeof createServer>;
let base: string;
const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + "/api/runs", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function readSse(res: Response): Promise<any[]> {
  const text = await res.text();
  return text.split("\n\n").map((b) => b.split("\n").find((l) => l.startsWith("data: "))).filter(Boolean).map((l) => JSON.parse(l!.slice(6)));
}

beforeAll(() => {
  server = createServer({ port: 0, runsDir, deps: makeDeps({ rawErrs: () => 1, delay: 40 }), connections: async () => [{ id: "aidbox", name: "Aidbox", purpose: "", address: "", state: "down", detail: "Not running", ms: 1 }] });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => { server.stop(true); rmSync(runsDir, { recursive: true, force: true }); });

describe("server", () => {
  test("serves the page, scenarios and connections", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("Fake patients, valid data.");
    expect(await (await fetch(base + "/api/scenarios")).json()).toEqual([{ name: "diabetes", title: "Diabetes" }, { name: "chile", title: "Chile" }]);
    expect(await (await fetch(base + "/api/connections")).json()).toMatchObject([{ id: "aidbox", state: "down" }]);
  });

  test("validates input and rejects foreign origins", async () => {
    expect((await post({ scenario: "diabetes", n: 0 })).status).toBe(400);
    expect((await post({ scenario: "diabetes", n: 201 })).status).toBe(400);
    expect((await post({ scenario: "nope", n: 1 })).status).toBe(400);
    expect((await post({ scenario: "diabetes", n: 1 }, { origin: "http://evil.example" })).status).toBe(403);
    const r = await fetch(base + "/api/connections", { headers: { host: "evil.example" } }).catch(() => null);
    if (r) expect(r.status).toBe(403);
  });

  test("one run at a time (409 with the active id); SSE streams live then replays", async () => {
    const r1 = await post({ scenario: "diabetes", n: 2 }, { origin: base });
    expect(r1.status).toBe(201);
    const { runId } = (await r1.json()) as any;
    const r2 = await post({ scenario: "diabetes", n: 1 });
    expect(r2.status).toBe(409);
    expect(((await r2.json()) as any).runId).toBe(runId);

    const live = await readSse(await fetch(`${base}/api/runs/${runId}/events`)); // attaches mid-run
    expect(live[0].type).toBe("run_started");
    expect(live.at(-1).type).toBe("run_done");
    const replay = await readSse(await fetch(`${base}/api/runs/${runId}/events`));
    expect(replay.length).toBe(live.length);

    const list = (await (await fetch(base + "/api/runs")).json()) as any;
    expect(list.runs[0].id).toBe(runId);
    expect(list.runs[0].summary.loaded).toBe(2);
    await Bun.sleep(20);
    expect((await post({ scenario: "diabetes", n: 1 })).status).toBe(201); // free again
    await Bun.sleep(600);
  });

  test("replays a finished run from disk", async () => {
    const id = "20250101-000000-diabetes";
    mkdirSync(join(runsDir, id));
    const evs = [{ type: "run_started", runId: id }, { type: "run_done", runId: id }];
    writeFileSync(join(runsDir, id, "events.jsonl"), evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const got = await readSse(await fetch(`${base}/api/runs/${id}/events`));
    expect(got.map((e) => e.type)).toEqual(["run_started", "run_done"]);
  });

  test("path traversal and unknown ids are refused", async () => {
    writeFileSync(join(runsDir, "..", "events.jsonl"), "{}\n");
    for (const id of ["..", "..%2F..%2Fetc", "%2e%2e", "a%2Fb", ".hidden"]) {
      const res = await fetch(`${base}/api/runs/${id}/events`);
      expect([400, 404]).toContain(res.status);
    }
    expect((await fetch(`${base}/api/runs/nonexistent/events`)).status).toBe(404);
    rmSync(join(runsDir, "..", "events.jsonl"), { force: true });
  });
});

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorReport } from "../src/errorReport.ts";
import { createServer } from "../src/server.ts";

const tmp = mkdtempSync(join(tmpdir(), "fbv-err-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const run = join(tmp, "20260101-000000-x");

const bundle = (system: string, display: string) => ({ entry: [
  { resource: { resourceType: "Patient", identifier: [{ system }] } },
  { resource: { resourceType: "Observation", code: { coding: [{ code: "1-8", display }] } } },
] });
const url = { severity: "error", messageId: "TYPE_SPECIFIC_CHECKS_DT_URL_EXAMPLE", message: "Example URLs are not allowed", expression: "Bundle.entry[0].resource.identifier[0].system", entryIndex: 0 };
const name = { severity: "error", messageId: "invalid", message: "Invalid display 'Wrong' for 'http://loinc.org#1-8'", expression: "Bundle.entry[1].resource.code", entryIndex: 1 };
const cascade = { severity: "error", messageId: "Reference_REF_CantMatchChoice", message: "Unable to find a profile match", expression: "Bundle.entry[1].resource.subject", entryIndex: 1 };
const minimum = { severity: "error", messageId: "Validation_VAL_Profile_Minimum", message: "Patient.name:official.prefix: minimum required = 1, but only found 0 (from x)", expression: "Bundle.entry[0].resource.name[0]", entryIndex: 0 };
const put = (pid: string, stage: string, b: unknown, issues: unknown[]) => {
  mkdirSync(join(run, pid), { recursive: true });
  writeFileSync(join(run, pid, `${stage}.bundle.json`), JSON.stringify(b));
  writeFileSync(join(run, pid, `${stage}.issues.json`), JSON.stringify(issues));
};
put("p01", "raw", bundle("http://example.org/x", "Wrong"), [url, name, name, cascade, { ...name, severity: "warning" }]);
put("p01", "round0", bundle("urn:oid:1", "Wrong"), [name, cascade]);
put("p01", "round1", bundle("urn:oid:1", "Right"), []);
put("p02", "raw", bundle("urn:oid:1", "Right"), []);
put("p02", "round0", bundle("urn:oid:1", "Right"), [minimum]); // only seen once the profile is set, and never fixed

test("groups errors by kind, with what it was, what it became and who fixed it", () => {
  const g = Object.fromEntries(errorReport(run).map((x) => [x.title, x]));
  expect(Object.keys(g).sort()).toEqual(["Placeholder web address", "Right code, wrong official name", "Something required is missing"]); // no follow-on errors, no warnings
  expect(g["Placeholder web address"]!.items).toEqual([expect.objectContaining({ patient: "p01", was: "http://example.org/x", now: "urn:oid:1", firstSeen: 0, fixedAt: 1 })]);
  expect(g["Right code, wrong official name"]!).toMatchObject({ resource: "Observation", items: [{ where: "code", was: "1-8 (Wrong)", now: "1-8 (Right)", fixedAt: 2 }] });
  expect(g["Something required is missing"]!.items).toMatchObject([{ patient: "p02", where: "name:official.prefix", was: "missing", firstSeen: 1, fixedAt: null }]);
});

test("not fixed when the generator crashed or the error came back; a skipped round keeps the fix number", () => {
  const dir = join(tmp, "20260101-000001-x"), b = bundle("http://example.org/x", "Right");
  const save = (pid: string, stage: string, issues: unknown[]) => {
    mkdirSync(join(dir, pid), { recursive: true });
    writeFileSync(join(dir, pid, `${stage}.bundle.json`), JSON.stringify(b));
    writeFileSync(join(dir, pid, `${stage}.issues.json`), JSON.stringify(issues));
  };
  const crash = { severity: "error", messageId: "LOCAL_builder", message: "crashed", expression: "Bundle" };
  save("p01", "raw", [url]); save("p01", "round0", [url]); save("p01", "round1", [crash]);
  save("p02", "raw", [url]); save("p02", "round0", []); save("p02", "round1", [url]);
  save("p03", "raw", [url]); save("p03", "round0", [url]); save("p03", "round2", []); // round 1's repair call failed
  const items = errorReport(dir).find((g) => g.title === "Placeholder web address")!.items;
  expect(items.map((i) => [i.patient, i.fixedAt])).toEqual([["p01", null], ["p02", null], ["p03", 3]]);
});

test("the page gets it by run id, and bad ids are refused", async () => {
  const server = createServer({ port: 0, runsDir: tmp, connections: async () => [] });
  const base = `http://127.0.0.1:${server.port}/api/runs`;
  expect(((await (await fetch(`${base}/20260101-000000-x/errors`)).json()) as unknown[]).length).toBe(3);
  expect((await fetch(`${base}/20260101-000000-none/errors`)).status).toBe(404);
  expect((await fetch(`${base}/..%2F..%2Fetc/errors`)).status).toBe(400);
  server.stop(true);
});

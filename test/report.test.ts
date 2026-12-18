import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport } from "../src/report.ts";

test("groups round-0 errors by rule and ignores other stages", () => {
  const dir = mkdtempSync(join(tmpdir(), "fbv-rep-"));
  const row = (patientId: string, stage: string | number, expression: string, messageId: string) =>
    JSON.stringify({ patientId, stage, severity: "error", message: "msg " + messageId, expression, messageId, resourceType: "Observation" });
  writeFileSync(join(dir, "issues.jsonl"), [
    row("p01", 0, "Bundle.entry[1].resource.code.coding[0].display", "Display_Name"),
    row("p01", 0, "Bundle.entry[2].resource.code.coding[1].display", "Display_Name"),
    row("p02", 0, "Bundle.entry[1].resource.code.coding[0].display", "Display_Name"),
    row("p02", 0, "Bundle.entry[0].resource", "Min_Required"),
    row("p03", "raw", "Bundle.entry[1].resource.x", "Raw_Only"),
    row("p03", 1, "Bundle.entry[1].resource.y", "Later"),
  ].join("\n") + "\n");
  const out = buildReport(dir);
  expect(out).toContain("`Display_Name` at `code.coding.display` | Observation | 3 | 2/3 (67%)");
  expect(out).toContain("Min_Required");
  expect(out).not.toContain("Raw_Only");
  expect(out).not.toContain("Later");
  expect(out.indexOf("Display_Name")).toBeLessThan(out.indexOf("Min_Required"));
  rmSync(dir, { recursive: true });
});

test("says so when there are no round-0 errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "fbv-rep-"));
  writeFileSync(join(dir, "issues.jsonl"), "");
  expect(buildReport(dir)).toContain("No round-0 errors");
  rmSync(dir, { recursive: true });
});

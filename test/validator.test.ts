import { expect, test } from "bun:test";
import { countIssues, isError, parseOutcome } from "../src/validator.ts";
import type { ValidationIssue } from "../src/types.ts";

const oo = await Bun.file(import.meta.dir + "/fixtures/bundle-broken.oo.json").json();
const issues = parseOutcome(oo);
const iss = (severity: ValidationIssue["severity"], messageId: string, entryIndex?: number): ValidationIssue =>
  ({ severity, messageId, message: "", expression: "", entryIndex });

test("parses every issue; strips comments; entryIndex and messageId", () => {
  expect(issues).toHaveLength(oo.issue.length);
  expect(issues.some((i) => i.expression.includes("/*"))).toBe(false);
  const display = issues.find((i) => i.messageId === "Display_Name_for__should_be_one_of__instead_of")!;
  expect(display).toMatchObject({ severity: "error", entryIndex: 1, expression: "Bundle.entry[1].resource.code.coding[0].display" });
  expect(issues.filter((i) => i.entryIndex === 2).length).toBeGreaterThan(0);
});

test("cascade issues are present but dropped from distinctErrors", () => {
  const cascade = issues.filter((i) => i.messageId === "Reference_REF_CantMatchChoice");
  expect(cascade.length).toBe(2);
  const c = countIssues(issues);
  const errs = issues.filter(isError);
  expect(c.errors).toBe(errs.length);
  const root = errs.filter((i) => i.messageId !== "Reference_REF_CantMatchChoice");
  expect(c.distinctErrors).toBe(new Set(root.map((i) => `${i.entryIndex}|${i.messageId}`)).size);
  expect(c.distinctErrors).toBeLessThan(c.errors);
  expect(c.warnings).toBe(issues.filter((i) => i.severity === "warning").length);
});

test("distinctErrors is never 0 while errors > 0", () => {
  const c = countIssues([iss("error", "Reference_REF_CantMatchChoice", 1), iss("error", "Reference_REF_CantMatchChoice", 2), iss("warning", "x")]);
  expect(c).toEqual({ errors: 2, distinctErrors: 2, warnings: 1 });
  expect(countIssues([iss("warning", "x")])).toEqual({ errors: 0, distinctErrors: 0, warnings: 1 });
});

test("an issue without a message-id extension falls back to code, then unknown", () => {
  const out = parseOutcome({ issue: [{ severity: "error", code: "invalid", details: { text: "a" } }, { severity: "error", details: { text: "b" } }] });
  expect(out.map((i) => i.messageId)).toEqual(["invalid", "unknown"]);
});

test("fatal counts as an error", () => {
  expect(isError(iss("fatal", "x"))).toBe(true);
  expect(isError(iss("warning", "x"))).toBe(false);
});

test("an unknown profile is an error: nothing was checked against it", () => {
  const issues = parseOutcome({ issue: [{ severity: "warning", code: "structure", details: { text: "x" },
    extension: [{ url: "http://hl7.org/fhir/StructureDefinition/operationoutcome-message-id", valueString: "VALIDATION_VAL_PROFILE_UNKNOWN_ERROR" }] }] });
  expect(issues[0]!.severity).toBe("error");
});

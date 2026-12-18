import { expect, test } from "bun:test";
import { checkReferences } from "../src/refcheck.ts";

const P = "urn:uuid:11111111-1111-4111-8111-111111111111";
const mk = (ref: string, extra: any = {}) => ({
  resourceType: "Bundle" as const,
  type: "transaction",
  entry: [
    { fullUrl: P, resource: { resourceType: "Patient" } },
    { fullUrl: "urn:uuid:22222222-2222-4222-8222-222222222222", resource: { resourceType: "Condition", subject: { reference: ref }, ...extra } },
  ],
});

test("valid references give no issues", () => {
  expect(checkReferences(mk(P))).toEqual([]);
});

test("a missing urn:uuid gives one synthetic error", () => {
  const issues = checkReferences(mk("urn:uuid:99999999-9999-4999-8999-999999999999"));
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({ severity: "error", messageId: "LOCAL_unresolved_reference", entryIndex: 1 });
  expect(issues[0]!.expression).toBe("Bundle.entry[1].resource.subject.reference");
});

test("finds nested references in arrays", () => {
  const issues = checkReferences(mk(P, { evidence: [{ detail: [{ reference: "Observation/x" }] }] }));
  expect(issues.map((i) => i.expression)).toEqual(["Bundle.entry[1].resource.evidence[0].detail[0].reference"]);
});

test("contained refs are left to the jar", () => {
  expect(checkReferences(mk("#c1"))).toEqual([]);
});

import { expect, test } from "bun:test";
import { normalize } from "../src/normalize.ts";
import type { ScenarioConfig } from "../src/types.ts";

const scenario: ScenarioConfig = {
  name: "t", title: "t", systemPrompt: "", sketchSchema: "",
  profiles: { Patient: "http://p/patient", Condition: "http://p/condition" },
  bannedExtensionSuffixes: ["us-core-race", "us-core-birthsex"],
  identifierSystem: "urn:oid:1.2.3", aidboxPreload: [],
};
const UUID = /^urn:uuid:[0-9a-f-]{36}$/;
const messy = () => ({
  resourceType: "Bundle" as const, type: "collection",
  entry: [
    {
      resource: {
        resourceType: "Patient", id: "p01",
        extension: [{ url: "http://x/us-core-race", extension: [] }, { url: "http://x/keep", valueString: "k" }],
        identifier: [{ system: "http://example.org/mrn", value: "1" }],
      },
    },
    {
      fullUrl: "Condition/c1",
      resource: { resourceType: "Condition", id: "c1", meta: { profile: ["http://old"] }, subject: { reference: "Patient/p01" } },
    },
    {
      fullUrl: "urn:uuid:11111111-1111-4111-8111-111111111111", request: { method: "PUT", url: "x" },
      resource: { resourceType: "Observation", meta: { profile: ["http://keep/me"] }, subject: { reference: "p01" },
        focus: [{ reference: "#c" }, { reference: "Nowhere/1" }], extension: [{ url: "http://x/us-core-birthsex" }] },
    },
    // same fullUrl as the one above: must not merge
    { fullUrl: "urn:uuid:11111111-1111-4111-8111-111111111111", resource: { resourceType: "Observation", id: "o2" } },
  ],
});

test("fixes the messy bundle", () => {
  const input = messy();
  const snapshot = JSON.stringify(input);
  const { bundle, fixes } = normalize(input, scenario);
  expect(JSON.stringify(input)).toBe(snapshot); // pure
  expect(bundle.type).toBe("transaction");
  expect(fixes.length).toBeGreaterThan(0);
  const [p, c, o, o2] = bundle.entry;
  for (const e of bundle.entry) {
    expect(e.fullUrl).toMatch(UUID);
    expect(e.request).toEqual({ method: "POST", url: e.resource.resourceType });
    expect(e.resource.id).toBeUndefined();
    expect(e.resource.meta.source).toBe("urn:fake-but-valid");
  }
  expect(new Set(bundle.entry.map((e) => e.fullUrl)).size).toBe(4);
  expect(o!.fullUrl).toBe("urn:uuid:11111111-1111-4111-8111-111111111111"); // first keeps it
  expect(p!.resource.extension).toEqual([{ url: "http://x/keep", valueString: "k" }]);
  expect(o!.resource.extension).toBeUndefined();
  expect(p!.resource.identifier[0].system).toBe("urn:oid:1.2.3");
  expect(p!.resource.meta.profile).toEqual(["http://p/patient"]);
  expect(c!.resource.meta.profile).toEqual(["http://p/condition"]);
  expect(o!.resource.meta.profile).toEqual(["http://keep/me"]);
  expect(c!.resource.subject.reference).toBe(p!.fullUrl);
  expect(o!.resource.subject.reference).toBe(p!.fullUrl);
  expect(o!.resource.focus[0].reference).toBe("#c");
  expect(o!.resource.focus[1].reference).toBe("Nowhere/1");
  expect(o2!.fullUrl).not.toBe(o!.fullUrl);
});

test("an old Patient/p01 reference becomes the new urn:uuid", () => {
  const { bundle } = normalize(messy(), scenario);
  expect(bundle.entry[1]!.resource.subject.reference).toBe(bundle.entry[0]!.fullUrl!);
});

test("idempotent: normalizing the output yields zero fixes and the same bundle", () => {
  const once = normalize(messy(), scenario);
  const twice = normalize(once.bundle, scenario);
  expect(twice.fixes).toEqual([]);
  expect(twice.bundle).toEqual(once.bundle);
});

test("survives junk: no entry array, missing resource", () => {
  const { bundle } = normalize({ resourceType: "Bundle", type: "x" } as any, scenario);
  expect(bundle.entry).toEqual([]);
  const r = normalize({ resourceType: "Bundle", type: "transaction", entry: [{ fullUrl: "urn:uuid:x" } as any] }, scenario);
  expect(r.bundle.entry).toHaveLength(1);
});

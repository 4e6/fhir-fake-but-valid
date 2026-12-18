import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeFinding, lastClaudeCall, looksValidated, missingProfiles } from "../src/connections.ts";

test("missingProfiles finds the profiles the validator doesn't have", () => {
  const issue = (id: string, text: string) => ({ severity: "warning", details: { text }, extension: [{ url: "x/operationoutcome-message-id", valueCode: id }] });
  const oo = { issue: [issue("VALIDATION_VAL_PROFILE_UNKNOWN_ERROR", "Profile reference 'http://b' has not been checked"), issue("other", "'http://a' is fine")] };
  expect(missingProfiles(["http://a", "http://b"], oo)).toEqual(["http://b"]);
});

test("Claude: logged out is down, a recent failed call is a warning, an old one isn't", () => {
  const now = 10 * 3600_000;
  expect(claudeFinding({ loggedIn: false }, undefined).state).toBe("down");
  const limited = claudeFinding({ loggedIn: true, subscriptionType: "pro", email: "a@b.c" }, { at: now - 120_000, error: "You've hit your 5-hour limit" }, undefined, now);
  expect(limited.state).toBe("warn");
  expect(limited.detail).toContain("2 min ago, failed: You've hit your 5-hour limit");
  expect(limited.detail).not.toMatch(/a@b\.c|pro\b/); // the page is shown to others: no email, no plan
  // Any token or key counts as logged in, even a wrong one, until a call has worked since the start.
  for (const own of ["token", "api_key"] as const) {
    const check = (last?: { at: number; error?: string }) => claudeFinding({ loggedIn: true }, last, own, now, now - 1000);
    expect(check().state).toBe("warn");
    expect(check({ at: now }).state).toBe("ok");
    expect(check({ at: now - 2000 }).state).toBe("warn");
    expect(check({ at: now - 2000, error: "limit of the login used before" }).detail).not.toContain("limit");
    expect(check({ at: now, error: "Invalid API key" }).detail).toContain("failed: Invalid API key");
  }
  expect(claudeFinding({ loggedIn: true }, { at: now - 6 * 3600_000, error: "x" }, undefined, now).state).toBe("ok");
  // A key that Claude Code's own login stored isn't one of ours.
  expect(claudeFinding({ loggedIn: true, authMethod: "api_key" }, { at: now - 2000 }, undefined, now, now - 1000).state).toBe("ok");
});

test("lastClaudeCall reads the newest run and skips calls that never reached Claude", () => {
  const dir = mkdtempSync(join(tmpdir(), "fbv-"));
  const add = (run: string, lines: object[], at: number) => {
    mkdirSync(join(dir, run));
    writeFileSync(join(dir, run, "usage.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    utimesSync(join(dir, run, "usage.jsonl"), at, at);
  };
  expect(lastClaudeCall(dir)).toBeUndefined();
  add("b", [{ error: "claude exited with code 1:  limit" }, { error: "run aborted" }], 2000);
  add("c", [{ output: 5 }], 1000);
  expect(lastClaudeCall(dir)).toEqual({ at: 2000_000, error: "limit" });
});

test("another FHIR server's OperationOutcome doesn't pass for the validator's", async () => {
  expect(looksValidated({ resourceType: "OperationOutcome", issue: [{ severity: "error", code: "not-found", details: { text: "POST /validateResource not found" } }] })).toBe(false);
  expect(looksValidated(await Bun.file(import.meta.dir + "/fixtures/bundle-broken.oo.json").json())).toBe(true);
});

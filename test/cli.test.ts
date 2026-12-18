import { expect, test } from "bun:test";
import { renderTable } from "../src/cli.ts";

test("the live table fits the terminal and still counts hidden rows", () => {
  const rows = new Map(Array.from({ length: 50 }, (_, i) => [`p${i}`, { name: "N", stages: { raw: 1 }, status: i < 40 ? "loaded" : "waiting" }]));
  const lines = renderTable(rows, ["h"], { columns: 100, rows: 24 });
  expect(lines.length).toBeLessThan(24);
  expect(lines.at(-1)).toContain("errors now: 50   loaded 40");
  expect(lines.some((l) => l.startsWith("p49"))).toBe(true);
});

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface Row { patientId: string; stage: string | number; severity: string; message: string; expression: string; messageId: string; resourceType?: string }

const ruleOf = (r: Row) =>
  `${r.resourceType ?? "?"}|${r.messageId}|${r.expression.replace(/^Bundle\.entry\[\d+\]\.resource\.?/, "").replace(/\[\d+\]/g, "")}`;

/** Markdown table of the round-0 (after auto-fixes) error rules, most common first. */
export function buildReport(runDir: string): string {
  const f = join(runDir, "issues.jsonl");
  if (!existsSync(f)) return `No issues.jsonl in ${runDir}`;
  const rows: Row[] = readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l) as Row]; } catch { return []; }
  });
  const round0 = rows.filter((r) => r.stage === 0);
  const patients = new Set(round0.map((r) => r.patientId));
  // Patients with round-0 data but no error rows still count in the denominator.
  const all = new Set(rows.filter((r) => r.stage === 0 || r.stage === "raw").map((r) => r.patientId));
  const total = Math.max(patients.size, all.size, readPlanSize(runDir));
  const groups = new Map<string, { count: number; patients: Set<string>; example: string }>();
  for (const r of round0.filter((r) => r.severity === "error" || r.severity === "fatal")) {
    const key = ruleOf(r);
    const g = groups.get(key) ?? { count: 0, patients: new Set(), example: r.message };
    g.count++; g.patients.add(r.patientId);
    groups.set(key, g);
  }
  if (groups.size === 0) return `No round-0 errors in ${runDir}: every patient was valid after the auto-fixes.`;
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160);
  const lines = [
    `# Which rules reject realistic data (round 0, after auto-fixes)`, "",
    `| Rule | Resource | Count | Patients | Example message |`, `|---|---|---:|---:|---|`,
  ];
  for (const [key, g] of [...groups].sort((a, b) => b[1].count - a[1].count)) {
    const [type, id, path] = key.split("|");
    lines.push(`| \`${id}\` ${path ? `at \`${path}\`` : ""} | ${type} | ${g.count} | ${g.patients.size}/${total} (${Math.round((100 * g.patients.size) / total)}%) | ${esc(g.example)} |`);
  }
  return lines.join("\n");
}

function readPlanSize(dir: string): number {
  try { return JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")).length; } catch { return 0; }
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) { console.error("Usage: bun run src/report.ts <runDir>"); process.exit(2); }
  console.log(buildReport(resolve(dir)));
}

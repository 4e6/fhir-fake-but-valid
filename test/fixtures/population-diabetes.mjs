// A hand-written population module for the diabetes scenario, used by the tests (Claude writes its own in real runs).
const MALE = "James John Robert Michael William David Richard Joseph Thomas Charles Daniel Matthew Anthony Mark Donald Steven Paul Andrew Joshua Kenneth Kevin Brian George Timothy Ronald Edward Jason Jeffrey Ryan Jacob Gary".split(" ");
const FEMALE = "Mary Patricia Jennifer Linda Elizabeth Barbara Susan Jessica Sarah Karen Nancy Lisa Betty Margaret Sandra Ashley Kimberly Emily Donna Michelle Carol Amanda Dorothy Melissa Deborah Stephanie Rebecca Sharon Laura Cynthia".split(" ");
const FAMILY = "Smith Johnson Williams Brown Jones Garcia Miller Davis Rodriguez Martinez Hernandez Lopez Gonzalez Wilson Anderson Thomas Taylor Moore Jackson Martin Lee Perez Thompson White Harris Sanchez Clark Ramirez Lewis Robinson Walker Young Allen King Wright Scott Torres Nguyen Hill Flores Green Adams Nelson Baker Hall Rivera Campbell Mitchell Carter Roberts Gomez Phillips Evans Turner Diaz Parker Cruz Edwards Collins Reyes Stewart Morris Morales Murphy Cook Rogers Gutierrez Ortiz Morgan Cooper Peterson Bailey Reed Kelly Howard Ramos Kim Cox Ward Richardson Watson Brooks Chavez Wood James Bennett Gray Mendoza Ruiz Hughes Price Alvarez Castillo Sanders Patel Myers Long Ross Foster".split(" ");
const PLACES = [["Chicago", "IL"], ["Springfield", "IL"], ["Madison", "WI"], ["Columbus", "OH"], ["Austin", "TX"], ["Denver", "CO"], ["Tampa", "FL"], ["Raleigh", "NC"], ["Portland", "OR"], ["Albany", "NY"]];
const quarters = ["2024-01-15", "2024-04-15", "2024-07-15", "2024-10-15", "2025-01-15", "2025-04-15", "2025-07-15", "2025-10-15"];

export function patient(ctx) {
  const sex = ctx.pick(["male", "female"]);
  const age = ctx.int(40, 70);
  const birthDate = ctx.dateBetween(`${2026 - age - 1}-01-01`, `${2026 - age - 1}-12-31`);
  const [city, state] = ctx.pick(PLACES);
  const ckd = ctx.share("ckd", 0.3), htn = ctx.share("htn", 0.5);
  const trend = ctx.weighted([[-0.25, 3], [0, 4], [0.25, 3]]); // per year, in % points; negative = improving
  let a1c = ctx.normal(8, 0.6);
  const labs = [];
  quarters.forEach((q, k) => {
    const date = ctx.addDays(q, ctx.int(-10, 10));
    a1c = Math.min(12, Math.max(5.5, a1c + trend / 4 + ctx.normal(0, 0.15)));
    labs.push({ key: "hba1c", date, value: +a1c.toFixed(1) });
  });
  let egfr = ckd ? ctx.number(62, 78, 0) : ctx.number(70, 105, 0);
  const conditions = [{ key: "t2dm", onset: ctx.dateBetween("2012-01-01", "2023-06-30"), status: "active" }];
  for (const date of ["2024-06-20", "2025-06-20"]) {
    const d = ctx.addDays(date, ctx.int(-20, 20));
    egfr = ckd ? Math.max(35, egfr - ctx.number(8, 14, 0)) : Math.max(60, egfr - ctx.number(0, 3, 0));
    labs.push({ key: "creatinine", date: d, value: +(Math.min(2.5, 90 / Math.max(egfr, 30) * (sex === "male" ? 0.95 : 0.8))).toFixed(2) });
    labs.push({ key: "egfr", date: d, value: egfr });
    if (ckd && egfr < 60 && !conditions.some((c) => c.key === "ckd3")) conditions.push({ key: "ckd3", onset: ctx.addDays(d, ctx.int(1, 30)), status: "active" });
  }
  if (ckd && !conditions.some((c) => c.key === "ckd3")) conditions.push({ key: "ckd3", onset: "2025-08-01", status: "active" });
  if (htn) conditions.push({ key: "htn", onset: ctx.dateBetween("2014-01-01", "2024-01-01"), status: "active" });
  return { given: ctx.pick(sex === "male" ? MALE : FEMALE), family: ctx.pick(FAMILY), sex, birthDate, city, state, conditions, labs, story: `${age}-year-old with type 2 diabetes${ckd ? " and declining kidney function" : ""}.` };
}

export const facts = [
  { label: "Chronic kidney disease", target: 0.3, of: (s) => s.conditions.some((c) => c.key === "ckd3") },
  { label: "Hypertension", target: 0.5, of: (s) => s.conditions.some((c) => c.key === "htn") },
];

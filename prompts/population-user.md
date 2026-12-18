Write one JavaScript module that invents the patients of a synthetic cohort. It is run once per patient, for any cohort size from 1 to 500 (and for 2,000 when it is tested), with a different seed each time, so the same module must keep making new, varied, realistic patients.

Cohort description (N is the cohort size, not known in advance):
{{description}}

Contract:
- `export function patient(ctx)` returns ONE patient sketch as a plain object. Synchronous. It follows the JSON Schema below, without `id` (we add it).
- `export const facts = [{ label, target, of(sketch) }, ...]`: one entry for each proportion the description states (for example "about 30% develop chronic kidney disease" or "about half also have hypertension"). `label` is a short plain-English name, `target` a number from 0 to 1, and `of(sketch)` returns `true` or `false`, or `null` when the fact doesn't apply to that patient (they are left out of the count). It reads only the sketch, never `ctx`. Use `[]` only when the description states no proportion.
- `ctx.i` is the patient's number (0-based), `ctx.n` the cohort size, `ctx.palette` maps each palette key to its entry.
- Seeded helpers, the only source of randomness: `ctx.random()` (0 to 1), `ctx.int(a, b)` (inclusive), `ctx.number(a, b, decimals)`, `ctx.normal(mean, sd)`, `ctx.chance(p)`, `ctx.pick(list)`, `ctx.weighted([[value, weight], ...])`, `ctx.dateBetween(from, to)`, `ctx.addDays(date, days)` (dates are `YYYY-MM-DD` strings).
- `ctx.share(name, p)` is true for exactly round(p*N) of the N patients, spread at random, so a stated proportion holds even in a cohort of 10. **Use `ctx.share` for every proportion the description states, never `ctx.chance`**, and give each fact the same name and `p`. Decide dependent things from it (a patient who is in the "kidney disease" share gets the declining eGFR and the diagnosis).
- Plain modern JavaScript: no imports, no network, no files. `Math.random()`, `Date.now()` and `new Date()` without arguments are blocked and throw.

Rules:
- Make patients varied and believable. Put long lists at the top of the module: at least 60 given names for each sex and at least 120 family names, suited to the setting (country, language, region), and a realistic list of places. Mix ages across the range the description gives. Never copy a fixed example patient.
- Values must be clinically plausible and follow each patient's own story or profile. Measurements over time must be correlated, not independent draws: a patient's values start from their own baseline and drift (improving, stable or worsening as their story says), with a little noise.
- Every measurement is its own entry with its own date. Expand frequencies in the description into explicit entries: "quarterly for two years" is about 8 entries, "annual for two years" is 2-3 entries. A patient whose description says several tests must list all of them. Vary the exact days a little.
- Dates are `YYYY-MM-DD`, real calendar dates, none later than 2026-12-01, and never before the patient's `birthDate`. Observations, visits and measurements fall between 2024-01-01 and 2026-12-01 unless the description says otherwise. Onset dates of long-standing conditions may be earlier. Today is 2026-12-18.
- A condition that is stated to follow a lab (for example a diagnosis after eGFR falls below a limit) must come after the lab values that justify it, and the labs must agree with it.
- Use only keys and codes that appear in the palette, exactly as written.
- Two patients should not get the same full name (given + family). If the sketch has a `run` (national id number), it must be unique and in the setting's real format, with a valid check digit: derive its number from `ctx.i` so it can't repeat.
- Keep it compact. Write small helper functions.

JSON Schema of the sketch:
{{schema}}

Palette:
{{palette}}

Output only the module's code.

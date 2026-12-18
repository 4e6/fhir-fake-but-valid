This JavaScript module invents the patients of a synthetic cohort. It was run for 2,000 patients as a test and these problems turned up.

Cohort description:
{{description}}

Module:
```js
{{code}}
```

Problems:
{{problems}}

One patient it made:
{{sketch}}

JSON Schema of the sketch (without `id`):
{{schema}}

Palette:
{{palette}}

Fix the cause in the code. Keep the same contract: `export function patient(ctx)` and `export const facts = [{label, target, of(sketch)}]`, with `ctx.share(name, p)` for every stated proportion (exactly round(p*N) patients), the seeded helpers `ctx.random/int/number/normal/chance/pick/weighted/dateBetween/addDays`, and no `Math.random`, `Date.now` or `new Date()` without arguments. Dates are real `YYYY-MM-DD` dates between a patient's birth and 2026-12-01. Output only the whole corrected module.

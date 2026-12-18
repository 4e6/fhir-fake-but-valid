Write one JavaScript module that turns any planned patient into a FHIR R4 transaction Bundle. It runs once per patient, for a whole cohort, so it must handle every patient the schema allows.

Contract:
- `export function build(sketch, ctx)` returns the Bundle as a plain object. Synchronous and pure.
- `sketch` follows the JSON Schema below{{extra}}.
- `ctx.palette` maps each palette key to its entry (`{key, kind, system, code, display, unit?, referenceRange?}`). Take every code and display from there; never type them in.
- `ctx.uuid()` returns a new random uuid. `ctx.pick(list, salt)` returns an item of the list, always the same one for this patient and salt, for details the sketch doesn't have (a street, for example).
- Plain modern JavaScript: no imports, no network, no files, no `Date.now()` or `Math.random()`, no TypeScript.

Rules:
- Create every resource the sketch asks for, one per condition and one per lab. Copy sketch values exactly. Never skip an item: if a palette key is missing, throw an Error that names it.
- Don't invent facts that could contradict the sketch. For example, leave out a postal code rather than guess one, and use fictional 555-01xx phone numbers when the sketch has no phone.
- Set optional elements only when there is data for them; never output `undefined`, `null` or empty arrays.
- Write small helper functions instead of repeating structure.

The reference below was written for someone producing one Bundle by hand. Its FHIR rules, profile summary and example all apply to what `build` returns; ignore what it says about output format.

<reference>
{{guide}}
</reference>

JSON Schema of the sketch:
{{schema}}

Palette:
{{palette}}

Output only the module's code.

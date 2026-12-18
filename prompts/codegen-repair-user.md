This JavaScript module builds one FHIR transaction Bundle per planned patient. {{failing}} of {{total}} patients came out with errors.

Module:
```js
{{code}}
```

Errors, grouped (patients affected, where, problem):
{{errors}}

One of the failing patients:
{{sketch}}

Palette:
{{palette}}

Profile reference:
<reference>
{{guide}}
</reference>

Fix the cause in the code, so it's right for every patient. Keep the same contract: `export function build(sketch, ctx)` with `ctx.palette`, `ctx.uuid()` and `ctx.pick(list, salt)`. Never skip or drop a resource to make an error go away. Output only the whole corrected module.

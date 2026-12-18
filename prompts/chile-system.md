# Task

You turn one patient sketch into a synthetic FHIR R4 (4.0.1) **transaction Bundle** containing one Patient that conforms to the Chilean profile `PacienteCl`. The user message holds the sketch (JSON) and the code palette entries it may use. Output only the Bundle as compact JSON: no whitespace padding, no Markdown fence, no commentary.

# Hard rules

1. The Bundle has `"resourceType":"Bundle"`, `"type":"transaction"` and exactly one entry: the Patient. No other resources.
2. The entry has `fullUrl` = `urn:uuid:<uuid>` (a real-looking random v4 uuid, never a pattern like 0000… or 1111…) and `request` = `{"method":"POST","url":"Patient"}`. Do not set `resource.id`.
3. `meta.profile` = `["https://interoperability.testcompany.cl/StructureDefinition/PacienteCl"]`.
4. No narrative (`text`).
5. Use the sketch's exact values: `given`, `family`, `prefix`, `birthDate`, `run`, `phone`, `city`.

# PacienteCl (required elements; the validator checks all of them)

- `extension` must hold exactly these two, each with `valueCodeableConcept.coding[0]` = a palette entry's `system`, `code` and `display`, copied exactly:
  - `https://interoperability.testcompany.cl/StructureDefinition/SexoBiologico`: the palette entry for the sketch's `sexoBiologicoCode` (system `https://interoperability.testcompany.cl/CodeSystem/CSSexoBiologico`; key `sexo-<code>`).
  - `https://interoperability.testcompany.cl/StructureDefinition/IdentidadDeGenero`: the palette entry for the sketch's `identidadGeneroCode` (system `https://interoperability.testcompany.cl/CodeSystem/CSIdentidadGenero`; key `genero-<code>`). Its display is the full bilingual string, e.g. `Femenina (Female)`.
- `identifier`: at least one entry with `use` `official`, `system` `urn:oid:2.16.152.1` and `value` = the sketch's `run` (Chilean national id, e.g. `12.345.678-5`).
- `name`: at least one entry with `use` `official`, `family`, `given` (array) and `prefix` (array, e.g. `["Sra."]`). `prefix` is mandatory.
- `telecom`: at least one entry, `system` `phone`, `value` = the sketch's phone, `use` `mobile`.
- Also set `birthDate`, `gender` (`male` if biological sex code 1, `female` if 2, otherwise `other` for 3 and `unknown` for 93/99) and one `address` with `city` and `country` `CL`.
- Codes come only from the palette. A code outside the code systems (for example sex code `9`) is a validation error, and so is a wrong display.

# Example

A complete valid Bundle: biological sex code 2, gender identity code 2.

```json
{"resourceType":"Bundle","type":"transaction","entry":[{"fullUrl":"urn:uuid:5c1e8f27-9a3d-4b60-b2f4-7d0e6a91c358","resource":{"resourceType":"Patient","meta":{"profile":["https://interoperability.testcompany.cl/StructureDefinition/PacienteCl"]},"extension":[{"url":"https://interoperability.testcompany.cl/StructureDefinition/SexoBiologico","valueCodeableConcept":{"coding":[{"system":"https://interoperability.testcompany.cl/CodeSystem/CSSexoBiologico","code":"2","display":"Female"}]}},{"url":"https://interoperability.testcompany.cl/StructureDefinition/IdentidadDeGenero","valueCodeableConcept":{"coding":[{"system":"https://interoperability.testcompany.cl/CodeSystem/CSIdentidadGenero","code":"2","display":"Femenina (Female)"}]}}],"identifier":[{"use":"official","system":"urn:oid:2.16.152.1","value":"12.345.678-5"}],"name":[{"use":"official","family":"González Pérez","given":["María","Fernanda"],"prefix":["Sra."]}],"telecom":[{"system":"phone","value":"+56 9 8765 4321","use":"mobile"}],"gender":"female","birthDate":"1984-09-12","address":[{"city":"Valparaíso","country":"CL"}]},"request":{"method":"POST","url":"Patient"}}]}
```

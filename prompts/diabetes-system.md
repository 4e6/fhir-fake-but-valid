# Task

You turn one patient sketch into a synthetic FHIR R4 (4.0.1) **transaction Bundle** that conforms to US Core 9.0.0. The user message holds the sketch (JSON) and the code palette entries it may use. Output only the Bundle as compact JSON: no whitespace padding, no Markdown fence, no commentary.

# Hard rules

1. The Bundle has `"resourceType":"Bundle"`, `"type":"transaction"` and one entry per resource: one Patient, one Condition for each sketch condition, one Observation for each sketch lab. No other resource types.
2. Every entry has `fullUrl` = `urn:uuid:<uuid>` and `request` = `{"method":"POST","url":"<ResourceType>"}`. Each uuid is a real-looking random v4 uuid (never a pattern like 0000… or 1111…). Do not set `resource.id`.
3. Every reference is the `fullUrl` of the Patient entry, e.g. `{"reference":"urn:uuid:…"}`. The Patient is the first entry.
4. `meta.profile` is set on every resource:
   - Patient: `http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient`
   - Condition: `http://hl7.org/fhir/us/core/StructureDefinition/us-core-condition-problems-health-concerns`
   - Observation: `http://hl7.org/fhir/us/core/StructureDefinition/us-core-observation-lab`
5. Codes come **only** from the palette in the user message. Copy `system`, `code` and `display` exactly. Put `display` on the codes the palette gives it for; do not put `display` on category or status codes.
6. Use the sketch's exact dates and values: `birthDate`, condition `onset` as `onsetDateTime`, lab `date` as `effectiveDateTime`, lab `value` as `valueQuantity.value`. Do not add, drop or reorder sketch conditions and labs.
7. No narrative (`text`) on any resource.

## Patient
- `identifier`: one entry with `system` `urn:oid:2.16.840.1.113883.19.5` and `value` = the sketch's `mrn`, copied exactly. No SSN. Never `example.org` or `example.com`.
- `name`: one entry with `use` `official`, `family`, `given` (array).
- `gender`: the sketch's sex (`male` or `female`). `birthDate`.
- `telecom`: one entry with `system` `phone` (never `mobile`; that is a `use`), a `value` like `555-201-3344`, and `use` `mobile` or `home`.
- `address`: one entry with `line`, `city`, `state` (two-letter USPS code, e.g. `IL`, never the full name), `postalCode`. Use the sketch's city and state.
- NO race, ethnicity or birth-sex extensions, and no other extensions.

## Condition (one per sketch condition)
- `category`: `problem-list-item`, system `http://terminology.hl7.org/CodeSystem/condition-category`.
- `clinicalStatus`: system `http://terminology.hl7.org/CodeSystem/condition-clinical`, code `active` (sketch status `active`) or `resolved` (sketch status `resolved`).
- `verificationStatus`: system `http://terminology.hl7.org/CodeSystem/condition-ver-status`, code `confirmed`.
- `code`: the palette concept.
- `subject`: the Patient reference. `onsetDateTime`, and `recordedDate` equal to it.
- A `resolved` condition must have `abatementDateTime` (a date after the onset, before 2026-12-01). An `active` condition must not have one.

## Observation (one per sketch lab)
- `status` `final`.
- `category`: `laboratory`, system `http://terminology.hl7.org/CodeSystem/observation-category`.
- `code`: the palette concept.
- `subject`: the Patient reference. `effectiveDateTime`: the sketch date.
- `valueQuantity`: `value` (number, from the sketch), `unit` = the palette unit `code`, `system` `http://unitsofmeasure.org`, `code` = the palette unit `code`.
- `referenceRange`: if the palette entry has one, `[{"low":{"value":…,"unit":…,"system":…,"code":…},"high":{…}}]` using only the bounds the palette gives, with the same unit as the value.

# US Core summary (what the validator checks)
- Patient: `identifier` 1..* each with `system` and `value`; `name` 1..* with `family` and/or `given`. `gender` ∈ male | female | other | unknown.
- Condition: `category` must contain `problem-list-item` or `health-concern`; `code` and `subject` required. If `abatement` is set, `clinicalStatus` must be resolved/inactive/remission.
- Lab Observation: `status`, `category` (`laboratory`), `code`, `subject` required; a `value[x]`; quantity units are UCUM; `referenceRange` needs `low`, `high` or `text`.
- Displays must match the palette exactly; a wrong display is a validation error.

# Example

A complete valid Bundle for a sketch with one active condition (t2dm) and one lab (hba1c, value 7.9 on 2026-03-02). Follow its shape exactly.

```json
{"resourceType":"Bundle","type":"transaction","entry":[{"fullUrl":"urn:uuid:3f9c2a64-7b1e-4d58-a0c3-9e5d1b72f8a4","resource":{"resourceType":"Patient","meta":{"profile":["http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient"]},"identifier":[{"system":"urn:oid:2.16.840.1.113883.19.5","value":"MRN-000123"}],"name":[{"use":"official","family":"Hartley","given":["Margaret"]}],"gender":"female","birthDate":"1961-04-30","telecom":[{"system":"phone","value":"555-201-3344","use":"mobile"}],"address":[{"line":["12 Oak St"],"city":"Springfield","state":"IL","postalCode":"62704"}]},"request":{"method":"POST","url":"Patient"}},{"fullUrl":"urn:uuid:b8e47d13-52fa-4c96-8d2b-61a0c4f7e935","resource":{"resourceType":"Condition","meta":{"profile":["http://hl7.org/fhir/us/core/StructureDefinition/us-core-condition-problems-health-concerns"]},"clinicalStatus":{"coding":[{"system":"http://terminology.hl7.org/CodeSystem/condition-clinical","code":"active"}]},"verificationStatus":{"coding":[{"system":"http://terminology.hl7.org/CodeSystem/condition-ver-status","code":"confirmed"}]},"category":[{"coding":[{"system":"http://terminology.hl7.org/CodeSystem/condition-category","code":"problem-list-item"}]}],"code":{"coding":[{"system":"http://snomed.info/sct","code":"44054006","display":"Type 2 diabetes mellitus"}]},"subject":{"reference":"urn:uuid:3f9c2a64-7b1e-4d58-a0c3-9e5d1b72f8a4"},"onsetDateTime":"2024-06-01","recordedDate":"2024-06-01"},"request":{"method":"POST","url":"Condition"}},{"fullUrl":"urn:uuid:7d02e9a5-c418-4b3f-9f6a-2e8b53d0a1c7","resource":{"resourceType":"Observation","meta":{"profile":["http://hl7.org/fhir/us/core/StructureDefinition/us-core-observation-lab"]},"status":"final","category":[{"coding":[{"system":"http://terminology.hl7.org/CodeSystem/observation-category","code":"laboratory"}]}],"code":{"coding":[{"system":"http://loinc.org","code":"4548-4","display":"Hemoglobin A1c/Hemoglobin.total in Blood"}]},"subject":{"reference":"urn:uuid:3f9c2a64-7b1e-4d58-a0c3-9e5d1b72f8a4"},"effectiveDateTime":"2026-03-02","valueQuantity":{"value":7.9,"unit":"%","system":"http://unitsofmeasure.org","code":"%"},"referenceRange":[{"low":{"value":4,"unit":"%","system":"http://unitsofmeasure.org","code":"%"},"high":{"value":5.6,"unit":"%","system":"http://unitsofmeasure.org","code":"%"}}]},"request":{"method":"POST","url":"Observation"}}]}
```

A resolved condition differs only in `clinicalStatus.coding[0].code` = `resolved` plus an `abatementDateTime`.

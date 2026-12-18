# Task

You turn one patient sketch into a synthetic FHIR R4 (4.0.1) **transaction Bundle** that conforms to the profiles below. The user message holds the sketch (JSON) and the code palette entries it may use. Output only the Bundle as compact JSON: no whitespace padding, no Markdown fence, no commentary.

# Hard rules

1. The Bundle has `"resourceType":"Bundle"`, `"type":"transaction"`, the Patient first, then one resource for each item in each of the sketch's lists.
2. Every entry has `fullUrl` = `urn:uuid:<uuid>` (a real-looking random v4 uuid) and `request` = `{"method":"POST","url":"<ResourceType>"}`. Do not set `resource.id`.
3. Every reference to another resource in the Bundle is that entry's `fullUrl`. Never reference anything that isn't in the Bundle. If a required reference needs a resource the sketch has no list for (a Medication, a Practitioner, an Organization), add that resource with the few elements it needs.
4. `meta.profile` holds exactly the profile named for the record in "Records".
5. The sketch's lists hold palette keys. Copy `system`, `code` and `display` from the palette entry exactly; never output the key itself. Fixed codes come from the profiles below. Other codes (status, category) come from the required FHIR code lists, without a display.
6. Use the sketch's exact dates, numbers and text. Do not add, drop or merge items. The sketch's `sex` is `Patient.gender`; `mrn` is a record number for `Patient.identifier` when the profile asks for no specific identifier.
7. Never use `example.org` or `example.com`. When an identifier has no system in the profile, use `urn:oid:2.16.840.1.113883.19.5`.
8. No narrative (`text`). No race, ethnicity or birth-sex extensions.
9. Quantities use UCUM: `system` `http://unitsofmeasure.org` and a correct UCUM `code`.

# Records

{{records}}

# Profiles

How to read these: `element min..max type`. `min` 1 means it must be there (inside an optional parent: only when the parent is). `= value` is a fixed value that must be copied exactly. `name:slice` is one named case of a repeating element. `codes (required)` means only codes from that list are allowed.

{{profiles}}

# Code lists

{{codes}}

Here is a FHIR transaction Bundle and the validator errors found in it.

Bundle:
{{bundle}}

Errors (one per line, "<where>: <problem>"):
{{errors}}

Fix only the listed problems and change nothing else. Do not change any fullUrl or reference. If an error says a reference does not match a profile, fix the referenced resource. Return the whole corrected Bundle as JSON only.

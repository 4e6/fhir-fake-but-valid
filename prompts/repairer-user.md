Here is a FHIR transaction Bundle and the validator errors found in it.

Bundle:
{{bundle}}

Sketch the Bundle was made from:
{{sketch}}

Palette entries for this patient (use these codes and displays when an error is about a code or display):
{{palette}}

Errors (one per line, "<where>: <problem>"):
{{errors}}

Fix only the listed problems and change nothing else. Never remove a resource to make an error go away. If you must remove or replace an element (such as an extension that isn't allowed), keep the sketch data it held: move it to a standard element, e.g. a second surname into `name.family`. Do not change any fullUrl or reference. If an error says a reference does not match a profile, fix the referenced resource. Return the whole corrected Bundle as JSON only.

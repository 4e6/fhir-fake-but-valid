# Fake but Valid: test patients for any FHIR IG

Health Samurai Hackathon 2026 project. Give it an IG and a sentence describing a population. An LLM generates patients, the HL7 validator checks them against the IG's profiles and a terminology server, the LLM repairs them until there are 0 errors, and they load into Aidbox.

## Run it

Needs Bun, Java, Docker and a logged-in Claude Code (`claude`); LLM calls use your own Claude subscription. Git-ignored files you need: `tools/validator_cli.jar`, `aidbox/docker-compose.yaml`.

```sh
bun install
(cd aidbox && docker compose up -d)      # Aidbox on :8080
bun run validator                        # HL7 validator on :8099 with US Core + the Chilean IG; leave it running
bun run start                            # web page on http://localhost:3000
```

The strip at the top of the page shows the four things a run needs (Claude, the validator, the terminology server, Aidbox) and whether each one works; open it for details and fixes.

Or from the terminal:

```sh
bun run src/cli.ts run --scenario diabetes --n 5 --mode memory
bun run src/cli.ts run --scenario chile --n 3
bun run src/cli.ts run --scenario diabetes --n 50 --mode code
bun run src/cli.ts report <runDir>       # which profile rules the first drafts broke
bun run src/cli.ts cleanup <runDir|all>  # delete a run's patients from Aidbox
bun run src/cli.ts palette verify diabetes
bun test                                 # NET=1 bun test also calls the validator and the terminology server
```

**First draft** (`--mode`, or the second dropdown on the page):
- `code` (page default, fastest): the LLM plans the patients and writes one function that builds every Bundle; an error is fixed in the function, for everyone at once. 50 diabetes patients took 63 s and about $1, against 20 minutes and about $11 in `guided` mode. Up to 500 patients. The function is saved as `builder.v<k>.mjs` in the run folder. It runs in a separate process with no environment and a time limit; on macOS also without network, file writes, other processes or your home folder. **On other systems it isn't sandboxed.**
- `instant`: the first run of a scenario takes about a minute, while Claude writes two functions: one that invents patients (with seeded randomness, so "about 30%" holds exactly) and the builder from `code` mode. After a check (2,000 invented patients, then the builder on 50 new ones through the validator) they are saved in `generators/<scenario>/saved.json` (git-ignored, one per checkout). Every later run draws new, different patients from them with no Claude call, unless the validator finds an error that Claude then has to fix: 50 in a few seconds. Delete the file to have the functions written again. A changed scenario, guide or palette makes Claude write them again. Both functions run in the same sandbox as the `code` builder. Up to 500 patients.
- `guided` (CLI default): the prompt holds the IG guide and codes verified on the terminology server. Drafts are usually valid first time.
- `memory`: the LLM gets only the profile URLs, so you see what it knows by itself. Repairs always get the guide.

Error counts shown are distinct rule violations per resource; a patient loads only at 0 errors of any kind, with the planned number of Patients, Conditions and Observations. Each run keeps its plan, every round's bundle and issues, and `summary.json` in `runs/<id>/`.

### Use another IG

On the page, open "Use another IG", or from the terminal:

```sh
bun run src/cli.ts ig load hl7.fhir.uv.ips            # from packages.fhir.org; the page also takes a .tgz file
bun run src/cli.ts ig create "A travel clinic ..."    # Claude writes the profiles and code lists, the validator checks them
bun run src/cli.ts ig prepare <id> --profiles Patient-uv-ips,Condition-uv-ips --patients "Older adults with ..."
bun run src/cli.ts run --scenario <id> --n 5 --mode code
```

`prepare` reads the chosen profiles (8 at most), has Claude decide what to plan per patient, looks up every code it picked, and uploads the profiles and what they depend on to Aidbox. Everything is kept in `igs/<id>/` (git-ignored): the IG in `package/`, the instructions for Claude in `guide.md`, the plan format in `recipe.json`. The IG is loaded into the running validator again before every run.

- FHIR R4 only, and only IGs that don't bring a US Core newer than 9.0.0: the validator uses the newest one it has for everybody. For the same reason, an IG built on an older US Core is checked against 9.0.0.
- 0 errors on a created IG means it's well-formed, not that it says what you meant. Read the summary before you prepare it.
- If Aidbox refuses part of an IG, the run says so: the HL7 validator still checks the patients, Aidbox only in part.
- IG jobs and runs take turns, because they share the validator.

To build in a scenario with hand-written instructions instead, put a folder in `scenarios/` (config, population text, palette), a prompt in `prompts/` and a sketch schema in `src/scenarios.ts`, and start the validator with the IG.

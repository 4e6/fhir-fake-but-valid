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

Or from the terminal:

```sh
bun run src/cli.ts run --scenario diabetes --n 5 --mode memory
bun run src/cli.ts run --scenario chile --n 3
bun run src/cli.ts report <runDir>       # which profile rules the first drafts broke
bun run src/cli.ts cleanup <runDir|all>  # delete a run's patients from Aidbox
bun run src/cli.ts palette verify diabetes
bun test                                 # NET=1 bun test also calls the validator and the terminology server
```

**First draft** (`--mode`, or the second dropdown on the page):
- `guided` (CLI default): the prompt holds the IG guide and codes verified on the terminology server. Drafts are usually valid first time.
- `memory` (page default): the LLM gets only the profile URLs, so you see what it knows by itself. Repairs always get the guide.

Error counts shown are distinct rule violations per resource; a patient loads only at 0 errors of any kind, with the planned number of Patients, Conditions and Observations. Each run keeps its plan, every round's bundle and issues, and `summary.json` in `runs/<id>/`.

To add an IG: put a folder in `scenarios/` (config, population text, palette), a prompt in `prompts/` and a sketch schema in `src/scenarios.ts`, and start the validator with the IG.

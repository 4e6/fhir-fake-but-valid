# Fake but Valid: test patients for any FHIR IG

Health Samurai Hackathon 2026 project. Give it an IG and a sentence describing a population. An LLM generates patients, the HL7 validator checks them against the IG's profiles and a terminology server, the LLM repairs them until there are 0 errors, and they load into Aidbox.

## Run it

Needs Bun, Java, Docker and a logged-in Claude Code (`claude`); LLM calls use your own Claude subscription, or [an API key](#claude-login-token-or-api-key). Git-ignored files you need: `tools/validator_cli.jar`, `aidbox/docker-compose.yaml`.

```sh
bun install
(cd aidbox && docker compose up -d)      # Aidbox on :8080
bun run validator                        # HL7 validator on :8099 with US Core + the Chilean IG; leave it running
bun run start                            # web page on http://localhost:3000
```

### Run it in Docker or OrbStack instead

Needs only Docker (and an API key, or Claude Code once to make a token), plus an Aidbox on :8080 (from `aidbox/`, as above, or your own). In the project folder:

```sh
cp docker.env.example docker.env      # then put a Claude token or API key into it
mkdir -p runs igs generators aidbox
docker compose up -d --build          # the first time it builds two images and downloads FHIR packages: a few minutes
```

The page and MCP are on http://localhost:3000, as without containers. If `bun run start` already uses that port, stop it, or run `APP_PORT=3001 docker compose up -d`. The validator isn't published, so it doesn't clash with `bun run validator`.

- Runs, IGs and saved generators stay in this folder, shared with the version outside Docker; don't run both at once on the same folder. The paths MCP tools return are valid on your computer. To load an IG from a file through MCP, copy it into `igs/` first.
- Without a token or key, everything that makes no Claude call works: saved generators and your own agent through MCP.
- Code written by Claude or an agent runs in the `sandbox` container, without network, secrets, project folders or anything it could write to. If that container is down, runs fail; the code never runs elsewhere.
- Run `docker compose` from this folder: the file uses `${PWD}`. After changing the code: `docker compose up -d --build`.
- If the page can't be reached although everything is "Up": `docker compose restart`.
- On Linux, `runs/`, `igs/` and `generators/` must be writable for user 1000. Tested on OrbStack only.
- `docker compose exec app bun test` also tests what code can do in the sandbox. Terminal commands work the same way: `docker compose exec app bun run src/cli.ts cleanup <run id>`.

### Claude: login, token or API key

Every Claude call is a `claude -p` process. By default it uses Claude Code's own login on this computer (`claude auth login`). To use something else, copy `.env.example` to `.env` (in Docker: `docker.env.example` to `docker.env`), fill in one, and restart the app (in Docker: `docker compose up -d`; `docker compose restart` doesn't read the file again):

- `CLAUDE_CODE_OAUTH_TOKEN`: a token for your subscription, from `claude setup-token`.
- `FBV_ANTHROPIC_API_KEY`: an API key from platform.claude.com. Every call is billed to it. If both are set, the key is used.

A plain `ANTHROPIC_API_KEY` is ignored, so a key set in your shell for something else is never billed. Both files are git-ignored; the page never shows or asks for either.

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
- `code` (page default, fastest): the LLM plans the patients and writes one function that builds every Bundle; an error is fixed in the function, for everyone at once. 5 to 10 patients take about 20 to 30 s with Sonnet 5.5. With Opus 5.5, 50 diabetes patients took 63 s and about $1, against 20 minutes and about $11 in `guided` mode. Up to 500 patients. The function is saved as `builder.v<k>.mjs` in the run folder. It runs in a separate process with no environment and a time limit; on macOS also without network, file writes, other processes or your home folder. In Docker it runs in a container of its own with the same limits. **On other systems, outside Docker, it isn't sandboxed.**
- `instant`: the first run of a scenario takes 1 to 2 minutes, while Claude writes two functions: one that invents patients (with seeded randomness, so "about 30%" holds exactly) and the builder from `code` mode. After a check (2,000 invented patients, then the builder on 50 new ones through the validator) they are saved in `generators/<scenario>/saved.json` (git-ignored, one per checkout). Every later run draws new, different patients from them with no Claude call, unless the validator finds an error that Claude then has to fix: 50 in a few seconds. Delete the file to have the functions written again. A changed scenario, guide or palette makes Claude write them again. Both functions run in the same sandbox as the `code` builder. Up to 500 patients.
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

### Drive it from your own agent (MCP)

The server also speaks MCP at `http://localhost:3000/mcp` (the plain `http://localhost:3000/` works too, the page has the command under "Connect your agent", and `/llms.txt` tells an agent the same; Streamable HTTP, no sessions, no authentication: local use only). Your agent loads an IG, writes the two generator functions, runs them and analyzes the patients with its own tools. This app makes **no Claude call** in that loop (only `prepare_ig` uses the app's own Claude).

```sh
claude mcp add --transport http fake-but-valid http://localhost:3000/mcp
```

| Tool | What it does |
|---|---|
| `list_igs` | scenarios ready to use, their saved generators, IGs being set up |
| `load_ig` / `get_ig` / `prepare_ig` | load an IG from the registry or a local .tgz, follow the job, choose profiles and describe the patients |
| `get_authoring_guide` | writes `generators/<scenario>/guide.md`: description, IG guide, schema, palette, contract of both functions |
| `get_generator` | code paths (and, on request, the code) of `default` (the app's own pair, read-only) or a saved version |
| `save_generator` | saves a new version of a named generator (full code, or `from` + `edits`) after a check without the validator |
| `run_generator` | 1 to 500 patients, validated, not repaired; `load=true` also writes the valid ones to Aidbox |
| `get_run` | status, errors grouped by rule, and the files: `runs/<id>/plan.json`, `export/patients/*.json`, `export/resources.ndjson` |

Limits: one run or IG job at a time (the page shares the validator, and the run shows on the page); versions are never overwritten and nothing can be deleted; the code runs in the sandbox, which only isolates on macOS and in Docker; `resources.ndjson` ids are the bundles' uuids, not Aidbox's (see `loaded.json`).

To build in a scenario with hand-written instructions instead, put a folder in `scenarios/` (config, population text, palette), a prompt in `prompts/` and a sketch schema in `src/scenarios.ts`, and start the validator with the IG.

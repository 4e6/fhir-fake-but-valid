# fhir-fake-but-valid

**Fake but Valid: test patients for any FHIR® implementation guide.**

Describe a group of patients in plain words and pick a FHIR implementation guide (IG). Claude invents the patients and writes them as FHIR R4. The HL7 validator checks every one against the IG's profiles and a terminology server, Claude fixes what's wrong, in up to 3 rounds, and the patients that end up with 0 errors are loaded into [Aidbox](https://www.health-samurai.io/fhir-server), a FHIR server.

- **All patients are invented.** Don't put real patient data in: descriptions go to Anthropic, and codes go to a public terminology server.
- **Two scenarios are included**: US Core patients with type 2 diabetes, and patients for a Chilean IG. You can load other IGs from the FHIR registry, or describe one and have Claude write it.
- **Your own agent can drive it** [over MCP](#drive-it-from-your-own-agent-mcp).

It started as a project at the Health Samurai Hackathon 2026. It's for making test data on your own computer, not for production: it has no sign-in.

## Quick start with Docker

You need Docker (tested with OrbStack on a Mac), a free [Aidbox](https://aidbox.app) account for a development license, and either an Anthropic API key or Claude Code with your own subscription.

Clone this repository into your home folder and run everything below in its folder. A run needs all of it: without Aidbox, runs from the page and the terminal stop at the start.

**1. Start Aidbox.** The download holds new random passwords; git ignores it.

```sh
curl -fL https://aidbox.app/runme -o aidbox/docker-compose.yaml
(cd aidbox && docker compose up -d)
```

Open http://localhost:8080 and sign in with your Aidbox account to activate the license. The first start takes a few minutes, because it downloads FHIR packages.

**2. Give it access to Claude.**

```sh
cp docker.env.example docker.env
```

Open `docker.env` and fill in one line: an API key, or a token from `claude setup-token`. [More about the choice](#claude-api-key-token-or-login).

**3. Start the app.**

```sh
mkdir -p runs igs generators
docker compose up -d --build
```

The first time takes a few minutes: it builds two images and downloads more FHIR packages.

**4. Make patients.** Open http://localhost:3000. The strip at the top shows the four things a run needs: Claude, the validator, the terminology server and Aidbox. Open it for details and fixes. Claude's light stays yellow until a first call has worked. Set 3 patients and press **Run**: it takes about half a minute, and finished patients link to Aidbox.

To stop: `docker compose down`, and the same in `aidbox/`. Your runs, IGs and saved generators stay in this folder.

### If something doesn't work

- **The page doesn't open although everything is "Up"**: `docker compose restart`.
- **You changed `docker.env`**: `docker compose up -d`. A restart doesn't read it again.
- **You changed the code**: `docker compose up -d --build`.
- **Port 3000 is taken**: run `export APP_PORT=3001` first, then `docker compose up -d`, and open http://localhost:3001.
- **You already have an Aidbox**: skip step 1 and set `AIDBOX_SECRET` (the secret of its `root` client) in `docker.env`, and if it isn't on port 8080, also `AIDBOX_URL=http://host.docker.internal:<port>` (for the app) and `AIDBOX_PUBLIC_URL=http://localhost:<port>` (for links in your browser). It needs the two settings in `aidbox/docker-compose.override.yaml`.
- **Linux**: `runs/`, `igs/` and `generators/` must be writable for user 1000. Not tested yet.

Run `docker compose` from this folder: the file uses `${PWD}`, so that file paths are the same inside and outside the containers. To load an IG from a file through MCP, copy it into `igs/` first. The file paths that MCP tools return are valid on your computer.

## Run it without Docker

> **Use this on a Mac only.** The app runs code that Claude or your agent wrote. In Docker it runs in a container of its own. On macOS it gets no network, can't write files and can't read your home folder, so keep the clone inside your home folder. On Linux and Windows outside Docker it would run with your full access to files and the network.

You need [Bun](https://bun.sh) 1.4 or newer, Java 17 or newer, [Claude Code](https://code.claude.com) (`claude`), and Aidbox, which still runs in Docker (step 1 above).

```sh
bun install
curl -fL --create-dirs -o tools/validator_cli.jar https://github.com/hapifhir/org.hl7.fhir.core/releases/download/7.0.10/validator_cli.jar   # 200 MB
bun run validator        # leave it running; the first start downloads FHIR packages
bun run start            # in a second terminal; then open http://localhost:3000
```

Don't run this and the Docker version at the same time on the same folder.

## Claude: API key, token or login

Every call to Claude is a `claude -p` process: Claude Code, unmodified, with your own credentials. Put one of these in `docker.env` (Docker) or in `.env` (without Docker; copy `.env.example`), then run `docker compose up -d` or restart the app:

- `FBV_ANTHROPIC_API_KEY`: an API key from [platform.claude.com](https://platform.claude.com). Every call is billed to it. If both are set, the key is used.
- `CLAUDE_CODE_OAUTH_TOKEN`: a token for your own Claude subscription, from `claude setup-token`.

Without Docker you can also leave both out: then it uses the login of Claude Code on your computer (`claude auth login`).

Anthropic asks for API keys in products and services built on Claude; a subscription is for your own, ordinary use. Read [their terms](https://code.claude.com/docs/en/legal-and-compliance) before you run this for other people.

A run with 3 patients used about $0.10 of Sonnet 5.5 in our test. A plain `ANTHROPIC_API_KEY` is ignored, so a key set in your shell for something else is never billed. Git ignores both files, and the page never shows or asks for a credential. Without any, you can still work with [your own agent over MCP](#drive-it-from-your-own-agent-mcp), or run generators that were saved earlier; a fresh clone has none.

## Make patients

On the page, or in the terminal (in Docker, put `docker compose exec app` in front):

```sh
bun run src/cli.ts run --scenario diabetes --n 5 --mode code
bun run src/cli.ts run --scenario chile --n 3
bun run src/cli.ts report <run id>       # which profile rules the first drafts broke
bun run src/cli.ts cleanup <run id|all>  # delete a run's patients from Aidbox
bun run src/cli.ts palette verify diabetes
```

**How the first drafts are made** (`--mode`, or the second dropdown on the page):
- `code` (page default, fastest): the LLM plans the patients and writes one function that builds every Bundle; an error is fixed in the function, for everyone at once. 5 to 10 patients take about 20 to 30 s with Sonnet 5.5. With Opus 5.5, 50 diabetes patients took 63 s and about $1, against 20 minutes and about $11 in `guided` mode. Up to 500 patients. The function is saved as `builder.v<k>.mjs` in the run folder. It runs in a separate process with no environment and a time limit; on macOS also without network, file writes, other processes or your home folder. In Docker it runs in a container of its own with the same limits. **On other systems, outside Docker, it isn't sandboxed.**
- `instant`: the first run of a scenario takes 1 to 2 minutes, while Claude writes two functions: one that invents patients (with seeded randomness, so "about 30%" holds exactly) and the builder from `code` mode. After a check (2,000 invented patients, then the builder on 50 new ones through the validator) they are saved in `generators/<scenario>/saved.json` (git-ignored, one per checkout). Every later run draws new, different patients from them with no Claude call, unless the validator finds an error that Claude then has to fix: 50 in a few seconds. Delete the file to have the functions written again. A changed scenario, guide or palette makes Claude write them again. Both functions run in the same sandbox as the `code` builder. Up to 500 patients.
- `guided` (CLI default): the prompt holds the IG guide and codes verified on the terminology server. Drafts are usually valid first time.
- `memory`: the LLM gets only the profile URLs, so you see what it knows by itself. Repairs always get the guide.

Error counts shown are distinct rule violations per resource; a patient loads only at 0 errors of any kind, with the planned number of Patients, Conditions and Observations. Each run keeps its plan, every round's bundle and issues, and `summary.json` in `runs/<id>/`.

## Use another IG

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

## Drive it from your own agent (MCP)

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

Limits: one run or IG job at a time (the page shares the validator, and the run shows on the page); versions are never overwritten and nothing can be deleted; the code runs in the sandbox, which only isolates in Docker and, for a clone inside your home folder, on macOS; `resources.ndjson` ids are the bundles' uuids, not Aidbox's (see `loaded.json`).

To build in a scenario with hand-written instructions instead, put a folder in `scenarios/` (config, population text, palette), a prompt in `prompts/` and a sketch schema in `src/scenarios.ts`, and start the validator with the IG.

## Development

```sh
bun install
bun test             # NET=1 bun test also calls the validator and the terminology server
bun run typecheck
docker compose exec app bun test    # also tests what code can do in the sandbox
```

How the containers fit together is explained in `compose.yaml`: the validator is reachable only for the app, and code written by Claude or an agent runs in the `sandbox` container, without network, secrets, project folders or anything it could write to. If that container is down, runs fail; the code never runs elsewhere.

## License

[MIT](LICENSE). Content from others is listed in [THIRD_PARTY.md](THIRD_PARTY.md).

HL7 and FHIR are the registered trademarks of Health Level Seven International, and their use does not constitute endorsement by HL7.

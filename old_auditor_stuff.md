# Auditor: regression-test generation and backport validation

## What this directory does

Auditor is a Python workflow for a BackportBench task. It uses the task's Git
commits and digest-pinned Docker image to generate **new behavioral regression
tests** for the change from `source_before` to `source_after`. It runs the
**identical test files and command** on both versions: the tests should fail
with an assertion on the old source and pass on the fixed source. By default,
it then adapts an accepted suite to the older `target_before` commit and checks
whether that target exhibits the regression. A separate command can test the
saved backport on `target_after`. This is a test-generation and verification
system, **not** a tool that automatically patches production code.

The primary entry point is `main.py`; `README.md` contains additional
implementation notes. Run commands below from this directory (`new/`).

### Versions and evidence

| Version | Meaning | What Auditor checks |
| --- | --- | --- |
| `source_before` | Original source commit before the fix | Generated tests must execute and at least one expected test must fail by assertion. |
| `source_after` | Source commit containing the fix | All reported tests must pass. |
| `target_before` | Older target branch before a backport | Adapted tests should execute and expose an assertion failure. A passing suite is recorded, but does **not** verify a target regression. |
| `target_after` | Target branch after its fix | Optional, separate validation of saved adapted tests; all reported tests must pass. |

Source generation and target-before backporting run through `main.py`.
`validate_target_after.py` is independent and is **not** automatically run by
`main.py`. `--prepare-only` supports source and target-before checkouts; it
does not offer a target-after mode.

## Requirements and configuration

- Python 3.11+, Git, a running Docker daemon/CLI, and access to the dataset's
  repositories and Docker images. Docker is required even for preparation-only
  runs, because checkout preparation extracts build edits from the image.
- Install Python dependencies from `requirements.txt`: LangGraph,
  LangChain OpenAI integration, python-dotenv, GitPython, pandas and
  `tree-sitter-language-pack`.
- Generating tests requires an OpenAI-compatible chat-completions endpoint
  supporting tool calls. Automatic backporting additionally requires the
  separately installed and authenticated **Codex CLI** (`codex exec`), unless
  a custom porter is provided. Neither is required for an environment-only
  run; target-after validation uses neither model nor Codex.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env  # only if you do not already have .env
```

Configure `.env` (or set the same variables in your shell):

```dotenv
API_HOST=http://127.0.0.1
API_PORT=8317
API_KEY=your-key
API_MODEL=gpt-6.1-sol
API_TIMEOUT=600
```

`API_HOST` is the host without the port; the client constructs
`<API_HOST>:<API_PORT>/v1`. Existing environment variables override `.env`.
`API_MODEL` defaults to `gpt-6.1-sol`; `API_TIMEOUT` is the model-request
timeout, separate from the per-test-command timeout. For the default porter,
`CODEX_PORTER_SANDBOX` may be `read-only` (default), `workspace-write`, or
`danger-full-access`; choose the least privilege that works on your host.
Even if a less restrictive mode is selected, the porter is instructed not to
edit the checkout: it returns files for Auditor to apply.

### Dataset contract

The default dataset is `Test Dataset - JAVA (1).csv`. Pass
`--dataset path/to/data.csv` to select another CSV. `enviroment.py` looks up
exactly one row by `BackportBench Instance ID` and requires `Repo link`,
`Src Before`, `Src After`, `Target Before`, `Docker Image`, and
`Docker Image Digest`. `Target After` is optional for normal generation but
needed for target-after validation. The ID becomes the task/workspace name;
Docker image + digest select the execution environment. The bundled
`Testcase_Eva/` directory contains official Java, JavaScript, and Python
BackportBench CSVs and example environment patches. `commands_java.md`,
`commands_js.md`, and `commands_python.md` show first-ten-case batch commands
and target-after follow-ups.

## Everyday usage

```bash
# Full workflow: generate/validate source tests, then backport and test target-before.
python main.py --task-id uaa_795

# Generate/validate source tests without the Codex backport stage.
python main.py --task-id uaa_795 --no-backport-tests

# Choose a dataset and allow more generation/repair steps and test time.
python main.py --dataset 'Testcase_Eva/Test Dataset - JAVA (Official BackportBench).csv' \
  --task-id quarkus_700 --max-attempts 3 --max-steps 60 --test-timeout 1800 \
  --source-env-patch Testcase_Eva/java-env-first-10/quarkus_700/env.patch

# Prepare a single checkout/container without calling a model.
python main.py --task-id uaa_795 --mode source_before --prepare-only
python main.py --task-id uaa_795 --mode target_before --prepare-only

# Prepare one version and run a diagnostic in its persistent Docker container.
python main.py --task-id uaa_795 --mode source_after --command 'java -version'

# Backport a previously accepted attempt without regenerating source tests.
python main.py --task-id uaa_795 \
  --backport-suite workspace/temp/uaa_795/runs/<run_id>/suite_1.json

# Later, check all saved target suites against their Target After commits.
python validate_target_after.py --dataset 'Test Dataset - JAVA (1).csv'
```

`--command` implies preparation-only mode. In generation mode `--mode` must
remain `source_before`; the graph prepares **both** source versions regardless.
`--max-attempts` (default 3) bounds generation/repair rounds;
`--max-steps` (default 60) bounds model turns per round;
`--test-timeout` (default 1800 seconds) applies to each Docker validation
command, not to model calls. `--backport-tests` is enabled by default and
`--no-backport-tests` disables it. `--porter module:ClassName` replaces the
default `porter:CodexPorter`. `--source-env-patch` applies only to both source
checkouts (including source preparation-only mode); do not combine it with
target-only operations or `--backport-suite`. The patch must belong to the
selected task. `--backport-suite` cannot be combined with environment-only
options. A full run exits 0 only when the source suite is accepted and, when
backporting is enabled, the target-before regression is verified. A
`--command` run returns the command's exit status.

### What happens during a full run

1. `Auditor` loads the CSV row, updates/clones a **full** Git repository cache,
   and creates detached `source_before` and `source_after` checkouts.
2. It extracts approved image build changes, applies them to each checkout,
   optionally applies a source environment patch, and saves an independent
   original-commit `source.patch`. Each checkout gets its own persistent
   container using the task's Docker image.
3. A bounded LangGraph/LangChain agent inspects the diff, code, existing tests,
   build configuration, test conventions and observed environment with
   read-oriented tools. It submits a structured `TestSuite`: complete new
   `files` (`path`, `content`), one targeted `command`, all
   `expected_test_identifiers`, and a `rationale`.
4. Auditor preflights the paths, writes the suite into `source_before`, executes
   the command, then writes the **same** suite into `source_after` and runs the
   **same** command. It reads fresh JUnit XML and any supported coverage XML
   produced inside the mounted checkout. Validation feedback can drive a
   bounded repair; previous generated files are removed only if unchanged.
5. On acceptance, the default Codex porter inspects `target_before` in a
   separate session and returns adapted **new test files**, a command, test
   identifiers and rationale. Auditor applies and validates the adapted suite
   there. It exports CSV rows, suite manifests and responses regardless of
   whether the target regression is verified.

`source_before` acceptance requires a nonzero test command exit, every expected
identifier observed, at least one reported assertion failure among the
expected cases, and **no** reported runtime errors or skipped tests.
`source_after` acceptance requires exit code 0, every expected identifier
observed, all reported cases passing, and no suite errors. A compile failure,
timeout, missing report/test, skip or generic runtime failure is not evidence
of a regression. Tests must produce JUnit XML inside the checkout (Maven and
Gradle often do; pytest needs `--junitxml=...`; other runners need an existing
reporter). Parameterized tests must list the identifiers actually reported.
Coverage is read **only if** the command generates coverage.py/Cobertura or
JaCoCo XML; no coverage run is launched automatically. Behavior is observed,
but generated assertions still need human review.

## Available agent tools

The 27 read/inspection tools below live individually in `tools/`, are bound
to a `RepositoryContext` by `tools/__init__.py`, and accept a `version`
(`source_before` or `source_after` in normal generation) unless specified
otherwise. The separate `submit_test_suite` tool is the agent's **only**
submission interface; it does not execute arbitrary shell commands. The
validator, not the agent, executes the submitted command.

| Category | Tool | Purpose |
| --- | --- | --- |
| Navigate | `getRepositoryStructure` | List repository entries to a selected depth. |
| Navigate | `listFiles` | List files in a directory, optionally recursively and by glob. |
| Navigate | `findFiles` | Find files matching a filename/relative-path pattern. |
| Navigate | `readFile` | Read numbered line ranges with total line count and SHA-256. |
| Navigate | `getTheLineNumber` | Search text or a regex, reporting line numbers and nearby context. |
| Code | `getContextDetails` | Find all candidate definitions of a named symbol, with source/signatures. |
| Code | `getFileSymbols` | List parsed classes, functions, methods, variables and imports. |
| Code | `getReferences` | Find lexical references, **not** resolved identities. |
| Code | `getCallHierarchy` | Show syntactic incoming/outgoing call candidates. |
| Code | `getDependencies` | Inspect imports, candidate internal import targets and declared dependencies. |
| Code | `getClassHierarchy` | Show inheritance declaration candidates and possible subclasses/interfaces. |
| Compare | `getPatch` | Read the Git diff between permitted boundary commits, optionally for one file. |
| Compare | `getChangedSymbols` | Identify added/removed/modified parsed symbols in changed files. |
| Compare | `compareFiles` | Produce a unified diff of corresponding files across versions. |
| Compare | `compareSymbols` | Compare candidate definitions/signatures for a symbol across versions. |
| Compare | `getCommitDetails` | Inspect metadata of a version's **assigned commit only**. |
| Build/environment | `getEnvironmentConfigs` | Read build, dependencies, Docker, CI and test configuration. |
| Build/environment | `getEnvironmentDetails` | Observe installed runtime/build tool versions and container/resource facts. |
| Build/environment | `getModuleStructure` | Infer build roots and source/test module directories. |
| Build/environment | `getAvailableDependencies` | Separate declared dependencies from installed/cached observations. |
| Build/environment | `getTestCommands` | Suggest test commands from build/CI files; does **not** run them. |
| Tests/results | `getExistingTests` | Locate related existing tests using names and textual references. |
| Tests/results | `getTestDetails` | Inspect test implementation, definitions and related setup. |
| Tests/results | `getTestFixtures` | Locate fixture, helper, mock and test-resource candidates. |
| Tests/results | `getTestConventions` | Show representative tests and repository test conventions. |
| Tests/results | `getCoverageDetails` | Analyze **existing** coverage results, including measured changed lines/symbols when possible. |
| Tests/results | `getValidationFeedback` | Read a completed validation record, statuses, logs and failure details. |

Structural analysis in `tools/context.py` uses Tree-sitter for Java, Python,
JavaScript/TypeScript/TSX, Go, Rust, C/C++, C#, Kotlin and Ruby file extensions.
It reports syntax, not compiler-resolved types, dynamic dispatch or guaranteed
symbol identity. Unsupported files have no structural analysis. Read paths
must stay within the allowed checkout; `.git`, traversal and symlink escapes
are blocked. The agent cannot inspect unrelated Git history. The Docker
environment observation runs fixed diagnostics, not a general agent shell.

### Safety and repeatability

Generated paths must be **new** test/test-resource paths: no overwrites,
production-file edits, `.git` access or checkout escapes. Both trees are
preflighted before applying a source suite. On repair, Auditor removes only
its own still-unchanged files. The final attempt's files remain on disk even
if validation is unsuccessful. A Docker-client timeout may leave the process
inside the container running; repair stops to avoid racing that process.
Re-preparing a task checkout **replaces its local edits**; inspect or save
anything you need first. Docker containers persist after the CLI exits and
must be removed explicitly when no longer needed.

## Build environment and optional source patch

`build_environment.py` extracts the image working-tree changes **only** to
`build.gradle` and `uaa/build.gradle`, not every image modification. On the
first copy per Auditor run, it uses a fresh, unmounted, read-only, no-network
disposable container. The repository is assumed at `/<repository-name>`
(`/uaa` for UAA) unless a Python caller supplies
`task_info['image_repository_path']`. It replays the patch on each requested
source or target-before commit, leaving HEAD intact; direct, already-applied,
empty and three-way application outcomes are recorded. Conflict/extraction
failure stops preparation before an existing checkout is replaced.

`--source-env-patch` snapshots a datapoint-specific Git patch, including its
original path and SHA-256. It replays that patch on **both source copies only**
after the image build patch. Application outcomes are saved per version.
`source.patch` always compares the original source commits independently of
these uncommitted environment fixes. Image fixes and source patches prepare a
build environment; they do not themselves prove tests compile or pass.

## Backport and target-after workflows

The default `CodexPorter` in `porter.py` starts a fresh `codex exec` session
rooted at `target_before`, requests a schema-constrained JSON `TestSuite`,
and saves the prompt, schema, session events, stderr, returned candidate and
validation artifacts. It must retain behavioral assertions, use existing
dependencies and return files without changing production code. The
replaceable porter contract is a no-argument class exposing
`port(suite, target_root, artifact_dir) -> TestSuite`, selected with
`--porter your_module:YourPorter`. Auditor checks the adapted paths and runs
the Docker validator externally. `--backport-suite` accepts only a
`suite_<attempt>.json` with matching, accepted source validation evidence.
Existing target-before checkouts are reused after checking their commit;
existing test files cannot be overwritten. There is **no** target-after check
in the normal backport stage.

After backporting, run `python validate_target_after.py` to process **every**
`workspace/results/<task_id>/<run_id>.csv`. Optional flags are
`--results-dir`, `--dataset`, and `--test-timeout`. This reads the saved
`target_suite.json` plus the **actual exported files** under `target/`, creates
an isolated `Target After` checkout for each run, applies the image build
patch and test files, runs Docker/JUnit validation, and updates the CSV with
`target_after_status` and `target_after_apply_to`. It preserves existing
source/target-before results, keeps per-execution artifacts and continues
past individual failed runs. Missing target suites/commits and preparation
errors become `not_validated`. It exits 0 only if there is at least one run
and every run passes.

## Files, outputs and other utilities

| Location or module | Role |
| --- | --- |
| `main.py` | CLI, Git cache/copies, LangGraph workflow, model setup. |
| `enviroment.py` | Dataset lookup, pinned-image Docker sessions/commands and logged invocations; exports `Environment`, `environment`, and legacy `enviroement` aliases. |
| `build_environment.py` | Image build-fix extraction and Git patch replay. |
| `test_generation.py` | Agent prompt, tool-calling loop, suite schema and path checks. |
| `validation.py` | Apply/remove suite, Docker execution, fresh JUnit and optional coverage report parsing, feedback/acceptance. |
| `backport.py`, `porter.py` | Backport contract, Codex adapter, target validation and per-test CSV/file export. |
| `validate_target_after.py` | Independent batch target-after validation and CSV update. |
| `tools/` | Agent-facing repository inspection tools and shared restricted context. |
| `export_java_results.py` | Combine saved runs for the first 10 Java task IDs into `workspace/results/java_first_10_results.json`, including all four statuses and a complete added-test Git patch. Requires results for all 10; supports `--results-dir` and `--output`. |
| `export_docker_image_changes.py` | Separately extract **all** tracked and nonignored untracked image-repository changes into per-task clones/patches and a combined JSON; supports `--dataset`, `--limit` (0 = all), repeatable `--task-id`, `--output`, and `--artifacts-dir`. This is broader than Auditor's normal two-file build patch and does not alter running checkouts. |
| `Testcase_Eva/` | Benchmark CSVs, environment patches, first-ten environment-build examples, Go Docker cases, and auxiliary dataset preparation scripts; not an agent tool. |
| `test_agent.py`, `test_workflow.py`, `test_build_environment.py`, `test_backport.py`, `test_target_after.py` | Local automated tests using mocked model/Docker interactions. |

Key persisted paths (with a unique `<run_id>` per invocation):

```text
workspace/cache/repos/<repository>-<url-hash>/      # full Git cache
workspace/temp/<task_id>/
  source_before/  source_after/  target_before/     # detached checkouts
  source.patch                                     # original commit diff
  environment/<run_id>/
    build.patch  build.json                        # approved image edits/provenance
    source_env.patch  source_env.json              # if supplied
    source_before.json  source_after.json  target_before.json
  runs/<run_id>/
    suite_<attempt>.json  summary.json
    validation/attempt_<n>_source_before.json
    validation/attempt_<n>_source_after.json
    backport/                                     # optional porter and validation records
workspace/results/<task_id>/
  <run_id>.csv                                    # one row per unique test identifier
  <run_id>/
    source/  target/                              # readable exported test files
    source_suite.json  target_suite.json
    source_before_response.json  source_after_response.json
    target_before_response.json  target_after_response.json
    target_after_validation/<execution_id>/      # if independently validated
dockerlog/<task_id>/<run_id>/<version>/
  <timestamp>_<id>.json
  <timestamp>_<id>.stdout.log
  <timestamp>_<id>.stderr.log
```

Some optional paths appear only after their respective stage runs.
Target-after checkouts are isolated under
`workspace/temp/<task_id>/target_after_runs/<run_id>/<execution_id>/checkout/`.
Docker image-extraction logs also appear under the run's
`build_environment/` log folder. Every Docker invocation through `Environment`
(including failures and partial timeout output) has command, status, timing
and output logs. CSV case statuses include `passed`, `failed` (assertion),
`error`, `skipped`, `missing`, `timeout`, `not_run`, and `not_validated`;
the full report retains stdout/stderr, JUnit details, optional coverage and
Docker log references. Credentials, caches, artifacts and logs are ignored
by Git.

For direct Python use, `Auditor(load_task(task_id, dataset_path))` in `main.py`
can build the LangGraph via `create_agent(...)`; `Environment` also exposes
`setup(repository_path)` and `run_command(command, check=False, timeout=...)`.
String commands run via `/bin/sh -lc`, argv lists run directly, and commands
run in the bind-mounted `/workspace/<task_id>`. `setup` reuses a running
session for the same checkout and prints the container ID/debug command.

## Local checks

```bash
python -m unittest -v \
  test_agent test_workflow test_build_environment test_backport test_target_after
```

These tests use local Git and mocked model/Docker operations; they do not
require a live model endpoint or Docker daemon. For a real task, inspect the
saved suites, assertions, XML reports, validation JSON and Docker logs before
relying on the result.

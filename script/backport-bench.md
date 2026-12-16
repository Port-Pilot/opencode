# Backport benchmark wrapper

This is an **external runner**; it does not modify the Orchestrator workflow. The default input is
`selected_30_backportbench_sample.jsonl`. Its ten `ecosystem: "maven"` rows are the first Java batch.

```sh
bun install --frozen-lockfile
bun run backport:bench --count 10                  # list cases; no clones or model calls
bun run backport:bench --from 2 --count 3          # list Java cases 2–4
bun run backport:bench --mode run --count 1 --repos script/backport-bench-repos.example.json
# Re-verify a completed case without rerunning the model:
bun run backport:bench --mode recheck --from 1 --count 1 \
  --case-dir /tmp/opencode/backport-bench/run-<timestamp>/1237-uaa \
  --repos script/backport-bench-repos.example.json
```

`--mode run` calls the local development CLI with `--agent orchestrator --standalone --auto`, one
case at a time. Supply `--model provider/model` if no default model is configured. Use `--from N`
and `--count N` to control which and how many cases run (1-based positions among the Maven rows).
For other JSONL files, use `--input /absolute/path/to/cases.jsonl`. Results go into a unique
`run-<timestamp>` folder under `/tmp/opencode/backport-bench` (override with `--out`). Repository
clones are reused under `/tmp/opencode/backport-bench-cache` (override with `--cache`).

Edit the repository mapping before running. Each `url` may be an HTTPS Git URL or an **absolute**
local repository path. A mapping by numeric `line_no` overrides a mapping by repository name, for
example `"1084": { "url": "/absolute/path/to/tomcat", "verify": ["ant", "test"] }`. Verification
defaults to `"agent"`: replay AutoEnv's target environment patch, the implementation patch, and
AutoAuditor's optional tests patch in a **fresh checkout**, then run AutoEnv's target execution
script. This handles Maven, Gradle, and other Java build systems without assuming every Maven-labeled
benchmark row has a `pom.xml`. For an independently selected command, set `verify` to an argument
array such as `["mvn", "-B", "-ntp", "test"]`, plus `verifyDirectory` when needed; custom commands
run on the **implementation patch only** and must supply their own compatible environment and tests.
Older versions may require different JDKs or commands. Docker is needed by AutoEnv; a working model/provider and permission
to execute benchmark build scripts are also needed. `--auto` approves tool permissions: use only
repositories you trust and preferably a sandboxed machine.

Each benchmark `target_commit` is the **gold-answer fix**. The wrapper derives the target-before
commit from its single parent. It constructs an isolated agent Git repository containing only the
source and target-before histories; it refuses a case if the gold commit remains reachable there.
Neither the gold hash nor gold patch is sent to the agent. After the Orchestrator exports a
validated implementation patch, the wrapper clones a fresh target-before checkout, checks and
applies that patch, then runs the configured verification command. It records `goldExactTree` as
an _additional diagnostic_: a semantically correct backport can differ from the gold tree.

Per-case `agent.jsonl`, `agent.stderr`, `verify.log`, `verify.stderr`, and `result.json` preserve
the run evidence. `summary.json` collects statuses; the command exits nonzero if any case fails.
Recheck results go under the existing case's new `recheck-<timestamp>/` directory and do not
overwrite the previous evaluation or re-launch the Orchestrator.
Listing cases does not require network, Java, Docker, or model credentials. A live ten-case run
can require large clones and substantial model/build time, so start with `--count 1`.

## Official BackportBench Docker evaluation (separate wrapper)

The `backport:bench` command above runs the agent and **local** verification. Its `verified`
status is **not** the official BackportBench score. To evaluate the exported implementation
patch in the dataset's published image and tests, use the separate wrapper:

```sh
git clone https://github.com/coxhin/BackportBench.git /tmp/opencode/BackportBench
python3 -m venv /tmp/opencode/backportbench-venv
/tmp/opencode/backportbench-venv/bin/pip install -r /tmp/opencode/BackportBench/requirement.txt
docker pull backportbench/uaa:1237
bun run backport:bench:docker \
  --run-dir /tmp/opencode/backport-bench/run-2026-12-15T07-18-49.349Z \
  --bench-repo /tmp/opencode/BackportBench \
  --python /tmp/opencode/backportbench-venv/bin/python \
  --from 1 --count 1
```

This wrapper **does not rerun the model** and does not change the original run. It stages each
selected case's `.patches/orchestrator/backport.patch` and invokes the upstream
`eval/backport_run_evaluation.py` with one worker. The upstream evaluator runs the image's
`/check/before_apply.sh`, applies the patch, runs `/check/after_apply.sh`, and checks its
FAIL TO PASS / PASS TO PASS test sets. It uses the dataset's tests, not AutoEnv's generated
environment or auditor tests. Use `--from N --count N` to evaluate any cases present in that
run directory (the same Maven-row positions as `backport:bench`); pull their images first.
Docker must be running and accessible to the chosen Python interpreter.

The command prints `Benchmark results: <run-dir>/benchmark-<timestamp>`. Look at
`results.json` for per-case `benchmark-passed`, `f2p-failed`, `p2p-failed`, `both-failed`, or
`unclassified`; `report.json` is the upstream evaluator's raw report. `evaluator.log` and
`evaluator.stderr` contain diagnostics. `unclassified` is **not** a pass: the upstream report
does not identify which case failed to apply or encountered a runtime error.

# AutoAuditor implementation report

AutoAuditor generates behavioral regression tests for a Git backport. It uses
OpenCode's normal agent/model session to inspect code, propose a source suite,
adapt it to the older target, and revise tests from feedback. Replacing the
generation method later does not require changing the manifest or validator.

## Inputs and requirements

Give **Orchestrator** a repository (local Git directory or HTTPS URL), the
source commit containing the fix, and the target commit to receive it.
Orchestrator can infer the source-before commit for a single-parent change.
Start a new backport run for this workflow: earlier runs that published only
`test_cases.patch` have no accepted source or target suite manifests.

To try the modified checkout, run `bun run dev --standalone` from the
OpenCode repository, select **Orchestrator**, and prompt it with, for example:

```text
Backport <source-after commit> onto <target commit> in <repository URL or path>.
Generate and validate regression tests for the change.
```

- OpenCode needs a configured chat model with tool support, Git, and a POSIX
  shell (Git for Windows Bash on Windows).
- AutoEnv provides a source environment patch and runner script usable on
  **both source commits**, and a target pair usable **before and after the
  production backport**. An environment patch may be empty.
- AutoEnv's runner needs Docker for the normal workflow. It must bind-mount
  the current checkout, forward the chosen result variable into the container,
  and preserve the actual test exit code. Use the project's own framework.
  It can write language-neutral results JSON to `OPENCODE_AUDITOR_RESULT`,
  or write JUnit-compatible XML to `OPENCODE_AUDITOR_REPORT`.
- The validation tool requests OpenCode shell authorization for the registered
  script. Docker isolation, image pinning, and container cleanup depend on
  AutoEnv's script. A host timeout does not guarantee container cleanup.

### Results JSON

The environment variable contains a fresh path relative to the checkout.
Write directly from a reporter or convert the framework's structured output:

```json
{
  "cases": [
    { "id": "TestParser/empty input", "outcome": "assertion_failure" },
    { "id": "TestParser/valid input", "outcome": "passed" }
  ]
}
```

Use unique case IDs that match the submitted manifest. Supported outcomes are
`passed`, `assertion_failure`, `error`, and `skipped`. Include runner/setup
errors in the results; a process exit code alone is insufficient. If both
formats are written, JSON takes precedence. An invalid JSON report fails
validation instead of falling back to XML.

JUnit XML is a report format used by many languages. Runners that already
support it can keep using it; no Java dependency is needed. A framework
without usable per-test output needs a reporter or an adapter from AutoEnv.

## Process

1. **Prepare.** Orchestrator resolves commits, saves the original Git diff,
   and launches three child sessions. AutoAuditor receives the run ID and
   inspection paths for source-before, source-after, and unpatched target.
   AutoPatcher works on the production fix; AutoEnv works on environments.
2. **Propose source tests.** AutoAuditor calls `auto_auditor_submit` with
   `stage: "source"` and a suite containing `files` (`path` and `content`),
   `expected` (the IDs reported by the runner; `classname#name` or `name`
   for JUnit), and `rationale`.
   The tool saves a new versioned manifest and returns its artifact kind,
   path, and expected IDs. AutoAuditor reports the path, test selection, and
   runner requirements to Orchestrator.
3. **Register and validate.** Orchestrator registers the suite and AutoEnv's
   artifacts with `backport_update`, then sends AutoAuditor a follow-up in
   the same child session. The worker calls `auto_auditor_validate` with the
   run ID and stage; Orchestrator can run the same checks with
   `backport_validate`. The runtime applies the environment and identical
   submitted files in fresh detached checkouts, then runs the same
   registered script on the two source commits.
4. **Adapt to target.** The LLM adapts the accepted tests to the older APIs
   or harness while keeping their behavioral assertions. It submits a
   separate `target-before` suite (even when no adaptation is needed). The
   runtime records which accepted source artifacts it came from.
5. **Verify final backport.** The adapted suite first has to expose the
   regression on the unpatched target. Orchestrator assembles the target
   environment, AutoPatcher's production patch, and the adapted tests with
   `backport_apply`. `backport_validate` reruns the target in a fresh copy
   and exports just the production patch after acceptance.
6. **Correct and retry.** Orchestrator forwards evidence and blockers to
   the responsible child session. Auditor submits complete replacement
   suites, not incremental diffs. Artifact updates invalidate the affected
   checks and target assembly. Workers exchange paths and findings through
   Orchestrator; they do not message each other or relay patch contents.

## Acceptance rules

| Check          | Suite                         | Required evidence                                                                                           |
| -------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Source-before  | Source                        | Positive exit code; all expected IDs present; at least one expected assertion failure.                      |
| Source-after   | Same source files and runner  | Exit code 0; all expected IDs present and every reported test passes.                                       |
| Target-before  | Adapted target                | Same failure criteria as source-before. A passing baseline does not verify a regression.                    |
| Patched target | Same adapted files and runner | Same passing criteria as source-after, with current source proof, target baseline, and assembled candidate. |

Missing or ambiguous reports, missing expected cases, skipped cases, reported
runtime errors, host execution failures and timeouts fail validation. The
runtime checks the staged/tracked candidate before and after execution and
verifies artifact hashes. Test application preflights paths before writing:
only new conventional test/fixture paths are supported, with protection
against overwrites and escapes from the checkout. The validator creates the
test-only patch separately from environment and production changes.

Evidence depends on the runner's reporting conventions. The runtime
checks observed behavior; it cannot prove that an LLM-authored test expresses
the intended contract or that a runner classified an exception correctly.
Coverage and a separate benchmark-only target-after run are outside this
implementation; the final check uses the actual patched target candidate.

## Outputs

| Output                           | Where to find it                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Source and adapted target suites | `.patches/auto_auditor/{source,target}/suite-<id>.json`                                                             |
| Test-only patches                | `tests.patch` in each validation attempt's directory                                                                |
| Per-version evidence             | `check.json`, `results.json` or `junit.xml` when produced, and `docker_command.sh` snapshot                         |
| Check results                    | Phase, command, exit code, bounded diagnostics, case outcomes, missing IDs, acceptance, and evidence path           |
| Run record                       | `state.json` in the session-owned run directory; `memory.md` in the shared root records handoffs and evidence paths |
| Final production patch           | `.patches/orchestrator/backport.patch`, after all checks pass                                                       |

Validation attempts are retained under the run directory for debugging. Each
attempt gets a unique checkout and report path, so a late result from an
earlier attempt is not read as current evidence.

## Implementation map

- `packages/core/src/plugin/backport/auditor-workflow.ts`: LLM instructions.
- `packages/core/src/tool/plugin/backport/auditor.ts`: worker tools; checks
  the caller and the assigned child session against the parent run.
- `packages/core/src/plugin/backport/auditor-evidence.ts`: suite constraints,
  file preflight/application, report parsing, and acceptance rules.
- `packages/core/src/plugin/backport/orchestrator-workflow.ts`: Git copies,
  state and artifact hashes, evidence capture, validation, and final export.
- Orchestrator and AutoEnv instructions describe the handoffs and runner
  contract. `auto_env_validate` remains a separate placeholder; the live
  checks use the AutoEnv scripts registered with Orchestrator.
- [`backprotarchitecture.drawio`](backprotarchitecture.drawio): editable
  architecture, artifact ownership, and validation flow.

## Verification

- `bun run check` from the repository root passed all 37 typecheck tasks and
  lint (with pre-existing repository warnings).
- The focused Auditor evidence, Orchestrator workflow, and subagent tool
  suites passed **23 tests**. They exercised real local Git checkouts and
  subprocesses, including a conflicting patch and correction, missing results,
  artifact invalidation, and both source and target before/after checks.
- For the report-format update, **10 focused tests** passed, including a
  full fixture with JSON on the source and JUnit XML on the target.
- The editable diagram was parsed as XML. No live model/Docker run on a
  BackportBench task was performed.

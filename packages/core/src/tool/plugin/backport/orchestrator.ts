export * as OrchestratorTools from "./orchestrator.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { Permission } from "../../../permission.js"
import { AuditorEvidence } from "../../../plugin/backport/auditor-evidence.js"
import { OrchestratorWorkflow } from "../../../plugin/backport/orchestrator-workflow.js"
import { OrchestratorAgent } from "../../../plugin/backport/orchestrator.js"

const action = "backport"
const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,64}$/i))
const RunID = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/))
const Phase = Schema.Literals(["source", "target"])
const tools = [
  "backport_prepare",
  "backport_update",
  "backport_status",
  "backport_probe",
  "backport_apply",
  "backport_validate",
]
/** Patch assembly reports either a ready target checkout or the artifact that needs correction. */
const Application = Schema.Struct({
  status: Schema.Literals(["needs_patch", "applied"]),
  worktree: Schema.String,
  artifact: Schema.optionalKey(OrchestratorWorkflow.ArtifactKind),
  diagnostics: Schema.optionalKey(Schema.String),
})
/** Validation reports source or target results, failure evidence, and the final patch path when available. */
export const Validation = Schema.Struct({
  status: Schema.Literals([
    "needs_patch",
    "needs_review",
    "source_validated",
    "target_baseline_validated",
    "validated",
  ]),
  finalPatch: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.String),
  artifact: Schema.optionalKey(OrchestratorWorkflow.ArtifactKind),
  diagnostics: Schema.optionalKey(Schema.String),
  checks: Schema.optionalKey(Schema.Array(AuditorEvidence.Check)),
})

/** Expose the workflow operations as five tools reserved for the Orchestrator agent. */
export const Plugin = {
  id: "opencode.tool.backport",
  /** Capture Location services, register the tool handlers, and install their agent visibility filter. */
  effect: Effect.fn("OrchestratorTools.Plugin")(function* (ctx: Context) {
    const processes = yield* AppProcess.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const permission = yield* Permission.Service
    const workflow = OrchestratorWorkflow.make(processes, fs)
    /** Locate private run state under a hashed caller session ID, separate from shared worker artifacts. */
    const directory = (sessionID: string, runID: string) => runDirectory(global.tmp, sessionID, runID)
    /** Require Orchestrator identity and the caller's backport permission before accessing a run or repository. */
    const authorize = (context: Parameters<typeof Permission.invocation>[0], resource: string) =>
      context.agent !== OrchestratorAgent.id
        ? Effect.fail(new ToolFailure({ message: "Use the Orchestrator agent for backport tools" }))
        : permission.assert({ action, resources: [resource], save: [resource], ...Permission.invocation(context) })
    /** Return structured output to callers and the same information as JSON content for the model. */
    const result = <A extends object>(output: A) => ({ output, content: JSON.stringify(output), metadata: {} })
    /** Preserve the underlying workflow or permission error in a model-facing tool failure. */
    const failed = (error: Error) => new ToolFailure({ message: error.message, error })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "backport_prepare",
          options: { codemode: false, permission: action },
          description:
            "Resolve the source and target commits and prepare independent Orchestrator, AutoPatcher, AutoAuditor, and AutoEnv copies, shared patch directories, and memory.md. Defaults to the current repository; sourceBefore defaults to the source commit's sole parent. Accepts abbreviated commit hashes. Local artifacts live in the repository; remote runs use an isolated directory.",
          input: Schema.Struct({
            repository: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
            sourceBefore: Schema.optionalKey(Commit),
            sourceAfter: Commit,
            target: Commit,
          }),
          output: Schema.Struct({
            ...OrchestratorWorkflow.State.fields,
            runID: RunID,
            status: Schema.Literal("prepared"),
            paths: Schema.Record(Schema.String, Schema.String),
            memory: Schema.String,
          }),
          /** Authorize repository access, create a session-owned run, and prepare its workspaces and patch paths. */
          execute: (input, context) =>
            Effect.gen(function* () {
              const repository = OrchestratorWorkflow.repository(
                input.repository ?? ctx.location.directory,
                ctx.location.directory,
              )
              if (!repository)
                return yield* new ToolFailure({
                  message: "Supply a local Git path or an HTTPS repository URL without credentials",
                })
              yield* authorize(context, repository)
              yield* permission.assert({
                action: path.isAbsolute(repository) ? "external_directory" : "webfetch",
                resources: [repository],
                save: [repository],
                ...Permission.invocation(context),
              })
              const runID = randomUUID()
              const run = directory(context.sessionID, runID)
              const output = yield* workflow.prepare(run, {
                ...input,
                repository,
                root: path.isAbsolute(repository) ? repository : run,
              })
              return result({ runID, ...output })
            }).pipe(Effect.mapError(failed)),
        })

        editor.add({
          name: "backport_update",
          options: { codemode: false, permission: action },
          description:
            "Record a worker instruction, response, dependency request, or finding in memory.md and update its session/status. Register generated or updated artifacts by shared filesystem path only. Patch contents never pass through this tool. Updated artifacts invalidate affected validation.",
          input: Schema.Struct({ runID: RunID, ...OrchestratorWorkflow.Update.fields }),
          output: OrchestratorWorkflow.State,
          /** Save a worker report and artifact registrations while holding this run's lock. */
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = directory(context.sessionID, input.runID)
              yield* authorize(context, run)
              return result(yield* locks.withLock(run)(workflow.update(run, input)))
            }).pipe(Effect.mapError(failed)),
        })

        editor.add({
          name: "backport_status",
          options: { codemode: false, permission: action },
          description:
            "Read persistent run state, worker sessions and statuses, shared patch locations, and validation status without reading patch contents.",
          input: Schema.Struct({ runID: RunID }),
          output: OrchestratorWorkflow.State,
          /** Read a consistent saved snapshot of worker progress, published artifacts, and validation state. */
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = directory(context.sessionID, input.runID)
              yield* authorize(context, run)
              return result(yield* locks.withLock(run)(workflow.status(run)))
            }).pipe(Effect.mapError(failed)),
        })

        editor.add({
          name: "backport_probe",
          options: { codemode: false, permission: action },
          description:
            "Try the original patch in a clean disposable target copy after AutoEnv publishes the target environment and script. The script must support a build-only argument; its default mode runs build and tests. Mark coverage relevant only when existing tests exercise the fix. Reports application, build, and test outcomes separately; missing coverage requires new regression tests.",
          input: Schema.Struct({ runID: RunID, coverage: Schema.Literals(["relevant", "missing"]) }),
          output: Schema.Struct({
            status: Schema.Literals([
              "environment_conflict",
              "conflict",
              "build_failed",
              "tests_failed",
              "checkout_changed",
              "needs_tests",
              "direct",
            ]),
            diagnostics: Schema.String,
            build: Schema.optionalKey(
              Schema.Struct({ exitCode: Schema.NullOr(Schema.Number), diagnostics: Schema.String }),
            ),
            tests: Schema.optionalKey(
              Schema.Struct({ exitCode: Schema.NullOr(Schema.Number), diagnostics: Schema.String }),
            ),
          }),
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = directory(context.sessionID, input.runID)
              yield* authorize(context, run)
              const state = yield* workflow.status(run)
              if (state.artifacts.targetCommand)
                yield* permission.assert({
                  action: "shell",
                  resources: [`sh ${state.artifacts.targetCommand.path}`],
                  ...Permission.invocation(context),
                })
              return result(yield* locks.withLock(run)(workflow.probe(run, input.coverage)))
            }).pipe(Effect.mapError(failed)),
        })

        editor.add({
          name: "backport_apply",
          options: { codemode: false, permission: action },
          description:
            "Rebuild the disposable target copy and apply target environment, selected original or adapted backport, and any test patch. Returns the failing artifact on a conflict. Reapply after any patch update.",
          input: Schema.Struct({ runID: RunID }),
          output: Application,
          /** Rebuild the disposable target from the registered environment, implementation, and test patches. */
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = directory(context.sessionID, input.runID)
              yield* authorize(context, run)
              return result(yield* locks.withLock(run)(workflow.apply(run)))
            }).pipe(Effect.mapError(failed)),
        })

        editor.add({
          name: "backport_validate",
          options: { codemode: false, permission: action },
          description:
            "Collect fresh per-test evidence (case-results JSON or JUnit XML) using AutoEnv's registered script. Use source for both source commits, target-before for the unpatched target, and target for the final candidate after backport_apply. Only target can export the production patch.",
          input: Schema.Struct({ runID: RunID, phase: Phase }),
          output: Validation,
          /** Request permission for the selected script, then run source or target validation under the run lock. */
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = directory(context.sessionID, input.runID)
              yield* authorize(context, run)
              return result(
                yield* locks.withLock(run)(
                  workflow.validate(run, input.phase, (command) =>
                    permission.assert({ action: "shell", resources: [command], ...Permission.invocation(context) }),
                  ),
                ),
              )
            }).pipe(Effect.mapError(failed)),
        })
      })
      .pipe(Effect.orDie)

    // Hide these tools from other agents; each handler also enforces ownership through authorize().
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        if (event.agent === OrchestratorAgent.id) return
        for (const name of tools) delete event.tools[name]
      }),
    )
  }),
}

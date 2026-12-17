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

const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,64}$/i))
const tools = ["backport_prepare", "backport_status", "backport_update", "backport_apply", "backport_validate"]

export const Plugin = {
  id: "opencode.tool.backport",
  effect: Effect.fn("OrchestratorTools.Plugin")(function* (ctx: Context) {
    const processes = yield* AppProcess.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const permission = yield* Permission.Service
    const workflow = OrchestratorWorkflow.make(processes, fs)
    const authorize = (context: Parameters<typeof Permission.invocation>[0], resource: string) =>
      context.agent !== OrchestratorAgent.id
        ? Effect.fail(new ToolFailure({ message: "Use the Orchestrator agent for backport tools" }))
        : permission.assert({ action: "backport", resources: [resource], ...Permission.invocation(context) })
    const locked = <A, E extends Error>(
      runID: string,
      context: Parameters<typeof Permission.invocation>[0],
      execute: (run: string) => Effect.Effect<A, E>,
    ) =>
      Effect.gen(function* () {
        const run = OrchestratorWorkflow.runDirectory(global.tmp, context.sessionID, runID)
        yield* authorize(context, run)
        return yield* OrchestratorWorkflow.locks.withLock(run)(execute(run))
      })
    const result = <A extends object>(output: A) => ({ output, content: JSON.stringify(output) })
    const failed = (error: Error) => new ToolFailure({ message: error.message, error })
    const options = { codemode: false, permission: "backport" }

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "backport_prepare",
          options,
          description:
            "Resolve the Git revisions and create disposable target copies. Requires a Docker image name and an explicit build argv; the image ID is optional.",
          input: Schema.Struct({
            repository: Schema.optionalKey(Schema.String),
            sourceBefore: Schema.optionalKey(Commit),
            sourceAfter: Commit,
            target: Commit,
            image: OrchestratorWorkflow.Image,
            build: OrchestratorWorkflow.Command,
          }),
          output: Schema.Struct({
            ...OrchestratorWorkflow.State.fields,
            runID: OrchestratorWorkflow.RunID,
            patcherOutput: Schema.String,
          }),
          execute: (input, context) =>
            Effect.gen(function* () {
              const repository = OrchestratorWorkflow.repository(
                input.repository ?? ctx.location.directory,
                ctx.location.directory,
              )
              if (!repository)
                return yield* new ToolFailure({ message: "Supply a local Git path or an HTTPS repository URL" })
              yield* authorize(context, repository)
              yield* permission.assert({
                action: path.isAbsolute(repository) ? "external_directory" : "webfetch",
                resources: [repository],
                ...Permission.invocation(context),
              })
              const runID = randomUUID()
              const run = OrchestratorWorkflow.runDirectory(global.tmp, context.sessionID, runID)
              return result({ runID, ...(yield* workflow.prepare(run, { ...input, repository })) })
            }).pipe(Effect.mapError(failed)),
        })
        editor.add({
          name: "backport_status",
          options,
          description: "Read saved commits, image, workspaces, and registered artifacts.",
          input: Schema.Struct({ runID: OrchestratorWorkflow.RunID }),
          output: OrchestratorWorkflow.State,
          execute: (input, context) =>
            locked(input.runID, context, workflow.status).pipe(Effect.map(result), Effect.mapError(failed)),
        })
        editor.add({
          name: "backport_update",
          options,
          description:
            "Record a worker handoff, assign the AutoAuditor child session, or register AutoPatcher's complete replacement patch.",
          input: Schema.Struct({
            runID: OrchestratorWorkflow.RunID,
            summary: Schema.String,
            auditorSession: Schema.optionalKey(Schema.String),
            useAdaptedPatch: Schema.optionalKey(Schema.Boolean),
          }),
          output: OrchestratorWorkflow.State,
          execute: (input, context) =>
            locked(input.runID, context, (run) => workflow.update(run, input)).pipe(
              Effect.map(result),
              Effect.mapError(failed),
            ),
        })
        editor.add({
          name: "backport_apply",
          options,
          description: "Apply the original production change or registered adaptation to a disposable target copy.",
          input: Schema.Struct({ runID: OrchestratorWorkflow.RunID }),
          output: Schema.Struct({
            status: Schema.Literals(["applied", "needs_patch"]),
            worktree: Schema.String,
            diagnostics: Schema.optionalKey(Schema.String),
          }),
          execute: (input, context) =>
            locked(input.runID, context, workflow.apply).pipe(Effect.map(result), Effect.mapError(failed)),
        })
        editor.add({
          name: "backport_validate",
          options,
          description:
            "Pull the supplied image if missing, verify its ID when provided, and run the build and optional patched-target tests. Build-only success does not export a validated patch.",
          input: Schema.Struct({ runID: OrchestratorWorkflow.RunID, buildOnly: Schema.Boolean }),
          output: Schema.Struct({
            status: Schema.Literals(["build_failed", "build_passed", "checkout_changed", "needs_review", "validated"]),
            evidence: Schema.String,
            finalPatch: Schema.optionalKey(Schema.String),
            build: Schema.Struct({
              command: Schema.Array(Schema.String),
              exitCode: Schema.NullOr(Schema.Number),
              diagnostics: Schema.String,
            }),
            check: Schema.optionalKey(AuditorEvidence.Check),
          }),
          execute: (input, context) =>
            locked(input.runID, context, (run) =>
              workflow.validate(
                run,
                (command) =>
                  permission.assert({ action: "shell", resources: [command], ...Permission.invocation(context) }),
                input.buildOnly,
              ),
            ).pipe(Effect.map(result), Effect.mapError(failed)),
        })
      })
      .pipe(Effect.orDie)

    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        if (event.agent === OrchestratorAgent.id) return
        for (const name of tools) delete event.tools[name]
      }),
    )
  }),
}

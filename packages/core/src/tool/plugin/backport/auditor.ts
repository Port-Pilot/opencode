export * as AuditorTool from "./auditor.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
import { Permission } from "../../../permission.js"
import { AuditorAgent } from "../../../plugin/backport/auditor.js"
import { AuditorEvidence } from "../../../plugin/backport/auditor-evidence.js"
import { OrchestratorAgent } from "../../../plugin/backport/orchestrator.js"
import { OrchestratorWorkflow } from "../../../plugin/backport/orchestrator-workflow.js"
import { Session } from "../../../session.js"
import { OrchestratorTools } from "./orchestrator.js"

const submit = "auto_auditor_submit"
export const name = "auto_auditor_validate"

export const Plugin = {
  id: "opencode.tool.auditor",
  effect: Effect.fn("AuditorTool.Plugin")(function* (ctx: Context) {
    const fs = yield* FSUtil.Service
    const processes = yield* AppProcess.Service
    const global = yield* Global.Service
    const permission = yield* Permission.Service
    const sessions = yield* Session.Service
    const workflow = OrchestratorWorkflow.make(processes, fs)
    const ownedRun = Effect.fnUntraced(function* (runID: string, context: Parameters<typeof Permission.invocation>[0]) {
      if (context.agent !== AuditorAgent.id)
        return yield* new ToolFailure({ message: "Use the AutoAuditor agent for this tool" })
      const child = yield* sessions.get(context.sessionID)
      if (child.agent !== AuditorAgent.id || !child.parentID)
        return yield* new ToolFailure({ message: "AutoAuditor must be an Orchestrator child session" })
      const parent = yield* sessions.get(child.parentID)
      if (parent.agent !== OrchestratorAgent.id)
        return yield* new ToolFailure({ message: "The parent session must be Orchestrator" })
      const run = OrchestratorWorkflow.runDirectory(global.tmp, parent.id, runID)
      yield* permission.assert({ action: "backport", resources: [run], ...Permission.invocation(context) })
      return run
    })
    const assigned = Effect.fnUntraced(function* (run: string, sessionID: string) {
      const state = yield* workflow.status(run)
      if (state.workers.auditor.sessionID !== sessionID)
        return yield* new ToolFailure({ message: "Orchestrator must record this AutoAuditor session for the run" })
    })
    const failed = (error: Error) => new ToolFailure({ message: error.message, error })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: submit,
          options: { codemode: false, permission: "backport" },
          description:
            "Save a candidate regression suite as a manifest of new test/fixture files, expected runner case IDs, and rationale. JSON uses the adapter's IDs; JUnit uses classname#name or name alone. Give Orchestrator the returned kind and path for registration. Use stage source or target-before.",
          input: Schema.Struct({
            runID: OrchestratorWorkflow.RunID,
            stage: AuditorEvidence.Stage,
            suite: AuditorEvidence.Suite,
          }),
          output: Schema.Struct({
            kind: Schema.Literals(["sourceSuite", "targetSuite"]),
            path: Schema.String,
            expected: Schema.Array(Schema.String),
          }),
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = yield* ownedRun(input.runID, context)
              const output = yield* OrchestratorWorkflow.locks.withLock(run)(
                assigned(run, context.sessionID).pipe(Effect.andThen(workflow.submit(run, input.stage, input.suite))),
              )
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failed)),
        })
        editor.add({
          name,
          options: { codemode: false, permission: "backport" },
          description:
            "Validate the registered source suite on both source commits, or the adapted suite on the unpatched target. Uses Orchestrator's run state and AutoEnv's registered script; cannot run arbitrary paths or validate/export the final backport.",
          input: Schema.Struct({ runID: OrchestratorWorkflow.RunID, stage: AuditorEvidence.Stage }),
          output: OrchestratorTools.Validation,
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = yield* ownedRun(input.runID, context)
              const output = yield* OrchestratorWorkflow.locks.withLock(run)(
                assigned(run, context.sessionID).pipe(
                  Effect.andThen(
                    workflow.validate(run, input.stage, (command) =>
                      permission.assert({ action: "shell", resources: [command], ...Permission.invocation(context) }),
                    ),
                  ),
                ),
              )
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failed)),
        })
      })
      .pipe(Effect.orDie)

    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        if (event.agent === AuditorAgent.id) return
        delete event.tools[submit]
        delete event.tools[name]
      }),
    )
  }),
}

export * as AuditorTool from "./auditor.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
import { Permission } from "../../../permission.js"
import { AuditorAgent } from "../../../plugin/backport/auditor.js"
import { OrchestratorAgent } from "../../../plugin/backport/orchestrator.js"
import { OrchestratorWorkflow } from "../../../plugin/backport/orchestrator-workflow.js"
import { Session } from "../../../session.js"

const submit = "auto_auditor_submit"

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
      if (state.auditorSession !== sessionID)
        return yield* new ToolFailure({ message: "Orchestrator must record this AutoAuditor session for the run" })
    })
    const failed = (error: Error) => new ToolFailure({ message: error.message, error })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: submit,
          options: { codemode: false, permission: "backport" },
          description:
            "Save new patched-target test files, their focused command argv, expected report IDs, and rationale. The suite is registered to the applied candidate automatically.",
          input: Schema.Struct({
            runID: OrchestratorWorkflow.RunID,
            suite: OrchestratorWorkflow.Suite,
          }),
          output: Schema.Struct({
            path: Schema.String,
            expected: Schema.Array(Schema.String),
          }),
          execute: (input, context) =>
            Effect.gen(function* () {
              const run = yield* ownedRun(input.runID, context)
              const output = yield* OrchestratorWorkflow.locks.withLock(run)(
                assigned(run, context.sessionID).pipe(Effect.andThen(workflow.submit(run, input.suite))),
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
      }),
    )
  }),
}

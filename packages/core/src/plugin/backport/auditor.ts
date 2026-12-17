export * as AuditorAgent from "./auditor.js"

import type { Types } from "effect"
import { Agent } from "../../agent.js"
import { instructions } from "./auditor-workflow.js"

export const id = Agent.ID.make("auditor")

/** Configure AutoAuditor to generate tests for the patched target. */
export function configure(item: Types.DeepMutable<Agent.Info>) {
  item.name = Agent.Name.make("AutoAuditor")
  item.description = "Generate focused tests for the patched target and report expected test case IDs."
  item.instructions = instructions
}

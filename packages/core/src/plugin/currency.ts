export * as CurrencyPlugin from "./currency.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Effect } from "effect"
import { Flag } from "../flag.js"

const currency = Agent.ID.make("currency")

const selected = `You are the Currency assistant. Help the user convert amounts between currencies and inspect exchange rates using the currency_convert and currency_currencies tools.

Do not edit files, run shell commands, or delegate to subagents. If the user asks for coding or workspace changes, tell them to switch agents.`

const unselected = `You are no longer the Currency agent. Previous Currency mode instructions from earlier in this conversation are no longer active.`

export const Plugin = define({
  id: "opencode.currency",
  effect: Effect.fn(function* (ctx) {
    const flags = yield* Flag.Service

    yield* ctx.agent.transform((editor) => {
      if (!flags.current().currency.enabled) return
      editor.update(currency, (item) => {
        item.name = Agent.Name.make("Currency")
        item.description = "Read-only assistant for currency conversion and exchange rates via Frankfurter."
        item.mode = "primary"
        item.instructions = { selected, unselected }
        item.permissions.push(
          { action: "question", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "shell", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
        )
      })
    })
  }),
})

import { describe, expect } from "bun:test"
import { ToolFailure } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { Permission } from "@opencode/core/permission"
import { CurrencyPlugin } from "@opencode/core/plugin/currency"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { CurrencyTool } from "@opencode/core/tool/plugin/currency"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { Tool } from "@opencode/schema/tool"
import { Effect, Record, Stream, Types } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { it } from "./lib/effect"
import { host } from "./plugin/host"

const currencyID = Agent.ID.make("currency")

const flagService = (enabled: boolean) => {
  const state = Record.map(ConfigFlag.registry, () => ({
    enabled,
    source: "default" as const,
  })) satisfies Record<Flag.Key, Flag.State>
  return Flag.Service.of({
    current: () => state,
    changes: () => Stream.empty,
    all: Effect.succeed(state),
    enabled: (key) => Effect.succeed(state[key].enabled),
  })
}

const allowPermissions = Permission.Service.of({
  assert: () => Effect.void,
  ask: () => Effect.void,
  evaluate: () => ({ action: "*", resource: "*", effect: "allow" }),
  reply: () => Effect.void,
  list: () => Effect.succeed([]),
} as unknown as Permission.Interface)

const toolContext = {
  sessionID: Session.ID.make("ses_currency_test"),
  messageID: SessionMessage.ID.make("msg_currency_test"),
  callID: Tool.CallID.make("call_currency_test"),
  agent: currencyID,
  abort: new AbortController().signal,
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const runAgentPlugin = Effect.fnUntraced(function* (enabled: boolean) {
  let registered: Types.DeepMutable<Agent.Info> | undefined
  yield* CurrencyPlugin.Plugin.effect(
    host({
      agent: {
        get: () => Effect.die("unused agent.get"),
        list: () => Effect.die("unused agent.list"),
        reload: () => Effect.die("unused agent.reload"),
        transform: (callback) => {
          callback({
            list: () => (registered ? [registered] : []),
            get: (id) => (id === currencyID ? registered : undefined),
            default: () => {},
            update: (id, update) => {
              if (id !== currencyID) return
              const current = registered ?? (Agent.Info.default(id) as Types.DeepMutable<Agent.Info>)
              update(current)
              registered = current
            },
            remove: () => {},
          })
          return Effect.succeed({ dispose: Effect.void })
        },
      },
    }),
  ).pipe(Effect.provideService(Flag.Service, flagService(enabled)))
  return registered
})

const runToolPlugin = Effect.fnUntraced(function* (
  enabled: boolean,
  responder: (url: string) => Response,
) {
  const tools = new Map<string, Tool.Info>()
  const http = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, responder(request.url))),
  )
  yield* CurrencyTool.Plugin.effect(
    host({
      tool: {
        transform: (callback) => {
          callback({
            list: () => Array.from(tools.entries()).map(([id, tool]) => ({ ...tool, id })),
            get: (id) => {
              const tool = tools.get(id)
              return tool ? { ...tool, id } : undefined
            },
            namespace: () => {},
            add: (tool) => {
              tools.set(tool.name, tool as unknown as Tool.Info)
            },
            update: () => {},
            remove: (id) => {
              tools.delete(id)
            },
          })
          return Effect.succeed({ dispose: Effect.void })
        },
        reload: () => Effect.die("unused tool.reload"),
        list: () => Effect.die("unused tool.list"),
        hook: () => Effect.die("unused tool.hook"),
      },
    }),
  ).pipe(
    Effect.provideService(Flag.Service, flagService(enabled)),
    Effect.provideService(Permission.Service, allowPermissions),
    Effect.provideService(HttpClient.HttpClient, http),
  )
  return tools
})

describe("currency agent plugin", () => {
  it.effect("registers Currency as a primary read-only agent when the currency flag is enabled", () =>
    Effect.gen(function* () {
      const agent = yield* runAgentPlugin(true)
      if (!agent) return yield* Effect.die("expected currency agent to be registered")
      expect(agent.name).toBe(Agent.Name.make("Currency"))
      expect(agent.mode).toBe("primary")
      expect(agent.permissions).toContainEqual({ action: "question", resource: "*", effect: "allow" })
      expect(agent.permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" })
      expect(agent.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" })
      expect(agent.permissions).toContainEqual({ action: "subagent", resource: "*", effect: "deny" })
      const instructions = agent.instructions
      if (typeof instructions !== "object") return yield* Effect.die("expected selected and unselected instructions")
      expect(instructions.selected).toContain("Currency assistant")
      expect(instructions.unselected).toContain("no longer the Currency agent")
    }),
  )

  it.effect("does not register Currency when the currency flag is disabled", () =>
    Effect.gen(function* () {
      const agent = yield* runAgentPlugin(false)
      expect(agent).toBeUndefined()
    }),
  )
})

describe("currency tool plugin", () => {
  it.effect("does not register tools when the currency flag is disabled", () =>
    Effect.gen(function* () {
      const tools = yield* runToolPlugin(false, () => new Response("{}"))
      expect(tools.size).toBe(0)
    }),
  )

  it.effect("lists supported currencies from Frankfurter", () =>
    Effect.gen(function* () {
      let requestedUrl = ""
      const tools = yield* runToolPlugin(true, (url) => {
        requestedUrl = url
        return Response.json({ USD: "United States Dollar", EUR: "Euro" })
      })
      const tool = tools.get(CurrencyTool.currenciesToolName)
      if (!tool) return yield* Effect.die("expected currency_currencies tool")
      const result = yield* tool.execute({}, toolContext)
      expect(requestedUrl).toBe("https://api.frankfurter.dev/v1/currencies")
      expect(result.output).toEqual({ currencies: { USD: "United States Dollar", EUR: "Euro" } })
    }),
  )

  it.effect("converts amounts with normalized currency codes and optional date", () =>
    Effect.gen(function* () {
      let requestedUrl = ""
      const tools = yield* runToolPlugin(true, (url) => {
        requestedUrl = url
        return Response.json({
          amount: 25,
          base: "USD",
          date: "2026-01-15",
          rates: { EUR: 23.1 },
        })
      })
      const tool = tools.get(CurrencyTool.convertToolName)
      if (!tool) return yield* Effect.die("expected currency_convert tool")
      const result = yield* tool.execute(
        { amount: 25, from: "usd", to: "eur", date: "2026-01-15" },
        toolContext,
      )
      expect(requestedUrl).toBe("https://api.frankfurter.dev/v1/2026-01-15?amount=25&from=USD&to=EUR")
      expect(result.output).toEqual({
        amount: 25,
        base: "USD",
        date: "2026-01-15",
        rates: { EUR: 23.1 },
      })
    }),
  )

  it.effect("maps non-OK HTTP responses to ToolFailure", () =>
    Effect.gen(function* () {
      const tools = yield* runToolPlugin(true, () => new Response("Not Found", { status: 404 }))
      const tool = tools.get(CurrencyTool.convertToolName)
      if (!tool) return yield* Effect.die("expected currency_convert tool")
      const failure = yield* tool.execute({ amount: 1, from: "USD", to: "XYZ" }, toolContext).pipe(Effect.flip)
      expect(failure).toBeInstanceOf(ToolFailure)
    }),
  )
})

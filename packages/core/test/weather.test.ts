import { describe, expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { WeatherPlugin } from "@opencode/core/plugin/weather"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { WeatherTool } from "@opencode/core/tool/plugin/weather"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"
import { agentHost, host } from "./plugin/host"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Agent.node, Tool.node, Location.node, Global.node]), [
    ...toolNodeReplacements(),
    Location.node.replace(Layer.succeed(Location.Service, location({ directory: AbsolutePath.make("/weather-test") }))),
  ]),
)

const sample = {
  latitude: 6.9,
  longitude: 79.9,
  timezone: "Asia/Colombo",
  current_units: { time: "iso8601", temperature_2m: "°C", wind_speed_10m: "km/h" },
  current: {
    time: "2026-12-05T12:00",
    temperature_2m: 29,
    relative_humidity_2m: 80,
    apparent_temperature: 33,
    weather_code: 3,
    wind_speed_10m: 12,
  },
  daily_units: { time: "iso8601", temperature_2m_max: "°C", precipitation_probability_max: "%" },
  daily: {
    time: ["2026-12-05"],
    weather_code: [3],
    temperature_2m_max: [30],
    temperature_2m_min: [null],
    precipitation_probability_max: [60],
    wind_speed_10m_max: [18],
  },
}

const setup = Effect.fnUntraced(function* (options?: {
  enabled?: boolean
  response?: () => Response
  denied?: boolean
}) {
  const agents = yield* Agent.Service
  const tools = yield* Tool.Service
  const requests: string[] = []
  const assertions: Permission.AssertInput[] = []
  const flags = Flag.testLayer([], { overrides: options?.enabled === false ? "-weather" : "weather" })
  yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
  yield* PlanPlugin.Plugin.effect(
    host({
      agent: agentHost(agents),
      tool: {
        transform: tools.transform,
        reload: tools.reload,
        list: tools.list,
        hook: () => Effect.succeed({ dispose: Effect.void }),
      },
    }),
  )
  yield* WeatherPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(Effect.provide(flags))
  yield* registerToolPlugin(WeatherTool.Plugin).pipe(
    Effect.provide(flags),
    Effect.provide(
      permissionLayer({
        assert: (input) =>
          Effect.gen(function* () {
            assertions.push(input)
            if (options?.denied)
              return yield* new Permission.BlockedError({
                rules: [],
                permission: input.action,
                resources: input.resources,
              })
          }),
      }),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url)
          return HttpClientResponse.fromWeb(request, options?.response?.() ?? Response.json(sample))
        }),
      ),
    ),
  )
  return { agents, tools, requests, assertions }
})

const call = (tools: Tool.Interface, name: string, input: unknown) =>
  executeTool(tools, {
    sessionID: Session.ID.make("ses_weather_test"),
    ...toolIdentity,
    agent: Agent.ID.make("weather"),
    call: { type: "tool-call", id: "call_weather", name, input },
  })

describe("Weather primary agent", () => {
  it.effect("is selectable alongside Build and Plan, with only weather and question tools permitted", () =>
    Effect.gen(function* () {
      const test = yield* setup()
      expect(
        (yield* test.agents.list())
          .filter((agent) => agent.mode !== "subagent" && !agent.hidden)
          .map((agent) => agent.id),
      ).toEqual([Agent.ID.make("build"), Agent.ID.make("plan"), Agent.ID.make("weather")])
      const agent = yield* test.agents.get(Agent.ID.make("weather"))
      if (!agent) return yield* Effect.die("Weather agent missing")
      expect((yield* toolDefinitions(test.tools, agent.permissions)).map((tool) => tool.name)).toEqual([
        WeatherTool.forecast,
        WeatherTool.locations,
      ])
      expect(Permission.evaluate("question", "*", agent.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "/source.ts", agent.permissions).effect).toBe("deny")
      expect(Permission.evaluate("shell", "git status", agent.permissions).effect).toBe("deny")
      expect(Permission.evaluate("subagent", "general", agent.permissions).effect).toBe("deny")
    }),
  )

  it.effect("does not register the agent or tools when the flag is disabled", () =>
    Effect.gen(function* () {
      const test = yield* setup({ enabled: false })
      expect(yield* test.agents.get(Agent.ID.make("weather"))).toBeUndefined()
      expect((yield* toolDefinitions(test.tools)).filter((tool) => tool.name.startsWith("weather_"))).toEqual([])
    }),
  )

  it.effect("returns location candidates and encodes the user query", () =>
    Effect.gen(function* () {
      const candidates = [{ name: "Colombo", latitude: 6.9, longitude: 79.9, country: "Sri Lanka" }]
      const test = yield* setup({ response: () => Response.json({ results: candidates }) })
      const result = yield* call(test.tools, WeatherTool.locations, { location: "Colombo, Sri Lanka" })
      expect(result.status).toBe("completed")
      expect(result.output.locations).toEqual(candidates)
      expect(new URL(test.requests[0]).searchParams.get("name")).toBe("Colombo, Sri Lanka")
      expect(test.assertions[0]).toMatchObject({ action: WeatherTool.locations, agent: "weather" })
    }),
  )

  it.effect("handles no matching locations", () =>
    Effect.gen(function* () {
      const test = yield* setup({ response: () => Response.json({}) })
      expect((yield* call(test.tools, WeatherTool.locations, { location: "Unknown place" })).output.locations).toEqual(
        [],
      )
    }),
  )

  it.effect("fetches a local forecast with explicit units and preserves unavailable readings", () =>
    Effect.gen(function* () {
      const test = yield* setup()
      const result = yield* call(test.tools, WeatherTool.forecast, { latitude: 6.9, longitude: 79.9, days: 3 })
      expect(result.status).toBe("completed")
      expect(result.output.forecast).toEqual(sample)
      const url = new URL(test.requests[0])
      expect(url.hostname).toBe("api.open-meteo.com")
      expect(url.searchParams.get("forecast_days")).toBe("3")
      expect(url.searchParams.get("timezone")).toBe("auto")
      expect(url.searchParams.get("temperature_unit")).toBe("celsius")
      expect(url.searchParams.get("wind_speed_unit")).toBe("kmh")
      expect(result.output.source).toBe(url.href)
    }),
  )

  it.effect("rejects invalid forecast input before making a request", () =>
    Effect.gen(function* () {
      const test = yield* setup()
      expect((yield* call(test.tools, WeatherTool.forecast, { latitude: 91, longitude: 0, days: 3 })).status).toBe(
        "error",
      )
      expect((yield* call(test.tools, WeatherTool.forecast, { latitude: 0, longitude: 0, days: 8 })).status).toBe(
        "error",
      )
      expect(test.requests).toEqual([])
    }),
  )

  it.effect("checks authorization before contacting the weather service", () =>
    Effect.gen(function* () {
      const test = yield* setup({ denied: true })
      expect((yield* call(test.tools, WeatherTool.forecast, { latitude: 0, longitude: 0, days: 1 })).status).toBe(
        "error",
      )
      expect(test.requests).toEqual([])
    }),
  )

  it.effect("returns an error for failed HTTP responses and malformed weather data", () =>
    Effect.gen(function* () {
      const failed = yield* setup({ response: () => new Response("Unavailable", { status: 503 }) })
      expect((yield* call(failed.tools, WeatherTool.forecast, { latitude: 0, longitude: 0, days: 1 })).status).toBe(
        "error",
      )
      const malformed = yield* setup({ response: () => Response.json({ current: "invalid" }) })
      expect((yield* call(malformed.tools, WeatherTool.forecast, { latitude: 0, longitude: 0, days: 1 })).status).toBe(
        "error",
      )
    }),
  )
})

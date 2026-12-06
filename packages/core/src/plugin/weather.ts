export * as WeatherPlugin from "./weather.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Effect } from "effect"
import { Flag } from "../flag.js"
import { WeatherTool } from "../tool/plugin/weather.js"

export const Plugin = define({
  id: "opencode.weather",
  effect: Effect.fn(function* (ctx) {
    const flags = yield* Flag.Service
    if (!(yield* flags.enabled("weather"))) return

    yield* ctx.agent.transform((editor) => {
      editor.update(Agent.ID.make("weather"), (item) => {
        item.name = Agent.Name.make("Weather")
        item.description = "Generate weather reports from current conditions and forecasts."
        item.mode = "primary"
        item.instructions = {
          selected: `You are in Weather mode. Help the user generate weather reports in this conversation.
Use weather_locations to find the requested place, then weather_forecast with its coordinates. If several places match and the user's intent is unclear, ask which one they mean. Ask for a location when none is provided. Never assume the project's directory is the user's location.
Always fetch weather data for a new report; never invent readings or use your training knowledge as a forecast. Request between 1 and 7 forecast days, defaulting to 3. Forecasts start today in the location's timezone; historical weather is not supported.
Report the resolved place, local observation time and timezone, current conditions, daily highs and lows, rain probability, and wind with units. Explain WMO weather codes in plain language. Treat null values as unavailable, never zero. Distinguish model-based current conditions from station observations. Include the Open-Meteo source link returned by the tool and say forecasts can change. These tools do not provide official severe-weather alerts.
If a tool fails, explain that fresh data is unavailable rather than making up a report. Stay focused on weather; ask the user to switch to Build or Plan for coding tasks. Do not edit files, execute shell commands, or delegate work to subagents.
You remain in Weather mode until the user switches agents.`,
          unselected: "You are no longer the Weather agent. Weather mode instructions no longer apply.",
        }
        item.permissions.push(
          { action: "*", resource: "*", effect: "deny" },
          { action: WeatherTool.locations, resource: "*", effect: "allow" },
          { action: WeatherTool.forecast, resource: "*", effect: "allow" },
          { action: "question", resource: "*", effect: "allow" },
        )
      })
    })
  }),
})

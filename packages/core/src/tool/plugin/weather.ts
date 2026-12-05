export * as WeatherTool from "./weather.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"

export const locations = "weather_locations"
export const forecast = "weather_forecast"

const Location = Schema.Struct({
  name: Schema.String,
  latitude: Schema.Finite,
  longitude: Schema.Finite,
  country: Schema.optionalKey(Schema.String),
  admin1: Schema.optionalKey(Schema.String),
})

const Locations = Schema.Struct({
  results: Schema.optionalKey(Schema.Array(Location)),
})

const Forecast = Schema.Struct({
  latitude: Schema.Finite,
  longitude: Schema.Finite,
  timezone: Schema.String,
  current_units: Schema.Record(Schema.String, Schema.String),
  current: Schema.Struct({
    time: Schema.String,
    temperature_2m: Schema.NullOr(Schema.Finite),
    relative_humidity_2m: Schema.NullOr(Schema.Finite),
    apparent_temperature: Schema.NullOr(Schema.Finite),
    weather_code: Schema.NullOr(Schema.Finite),
    wind_speed_10m: Schema.NullOr(Schema.Finite),
  }),
  daily_units: Schema.Record(Schema.String, Schema.String),
  daily: Schema.Struct({
    time: Schema.Array(Schema.String),
    weather_code: Schema.Array(Schema.NullOr(Schema.Finite)),
    temperature_2m_max: Schema.Array(Schema.NullOr(Schema.Finite)),
    temperature_2m_min: Schema.Array(Schema.NullOr(Schema.Finite)),
    precipitation_probability_max: Schema.Array(Schema.NullOr(Schema.Finite)),
    wind_speed_10m_max: Schema.Array(Schema.NullOr(Schema.Finite)),
  }),
})

export const Plugin = {
  id: "opencode.tool.weather",
  effect: Effect.fn("WeatherTool.Plugin")(function* (ctx: Context) {
    const flags = yield* Flag.Service
    if (!(yield* flags.enabled("weather"))) return
    const http = yield* HttpClient.HttpClient
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: locations,
          options: { codemode: false },
          description:
            "Find locations for a weather report. Returns coordinates and region/country to disambiguate places. No results means the user should refine the location.",
          input: Schema.Struct({
            location: Schema.String.check(Schema.isMinLength(2)).annotate({
              description: "City or postal code, optionally followed by country or region, e.g. Colombo, Sri Lanka",
            }),
          }),
          output: Schema.Struct({ source: Schema.String, locations: Schema.Array(Location) }),
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: locations,
                resources: [input.location],
                save: ["*"],
                ...Permission.invocation(context),
              })
              const url = new URL("https://geocoding-api.open-meteo.com/v1/search")
              url.search = new URLSearchParams({
                name: input.location,
                count: "5",
                language: "en",
                format: "json",
              }).toString()
              const data = yield* http
                .get(url.href)
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(Locations)),
                  Effect.timeout("20 seconds"),
                )
              const output = { source: url.href, locations: data.results ?? [] }
              return { output, content: JSON.stringify(output), metadata: {} }
            }).pipe(
              Effect.mapError((error) => new ToolFailure({ message: "Unable to find weather locations", error })),
            ),
        })
        editor.add({
          name: forecast,
          options: { codemode: false },
          description:
            "Fetch model-based current weather and a 1–7 day forecast starting today for coordinates from weather_locations. Uses local time, Celsius, km/h, and WMO weather codes. No historical data or official alerts.",
          input: Schema.Struct({
            latitude: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
            longitude: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
            days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 })),
          }),
          output: Schema.Struct({ source: Schema.String, forecast: Forecast }),
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: forecast,
                resources: [`${input.latitude},${input.longitude}`],
                save: ["*"],
                ...Permission.invocation(context),
              })
              const url = new URL("https://api.open-meteo.com/v1/forecast")
              url.search = new URLSearchParams({
                latitude: String(input.latitude),
                longitude: String(input.longitude),
                forecast_days: String(input.days),
                timezone: "auto",
                temperature_unit: "celsius",
                wind_speed_unit: "kmh",
                current: "temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m",
                daily:
                  "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max",
              }).toString()
              const data = yield* http
                .get(url.href)
                .pipe(
                  Effect.flatMap(HttpClientResponse.filterStatusOk),
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(Forecast)),
                  Effect.timeout("20 seconds"),
                )
              const output = { source: url.href, forecast: data }
              return { output, content: JSON.stringify(output), metadata: {} }
            }).pipe(
              Effect.mapError((error) => new ToolFailure({ message: "Unable to fetch the weather forecast", error })),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}

export * as CurrencyTool from "./currency.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Duration, Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"

const API_BASE = "https://api.frankfurter.dev/v1"
const TIMEOUT = Duration.seconds(10)

export const currenciesToolName = "currency_currencies"
export const convertToolName = "currency_convert"

const CurrencyCode = Schema.String.check(Schema.isPattern(/^[A-Za-z]{3}$/)).annotate({
  description: "Three-letter ISO 4217 currency code (e.g. USD, EUR, GBP)",
})

const DateString = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)).annotate({
  description: "Optional historical date in YYYY-MM-DD format",
})

export const CurrenciesInput = Schema.Struct({})

export const CurrenciesOutput = Schema.Struct({
  currencies: Schema.Record(Schema.String, Schema.String),
})

export const ConvertInput = Schema.Struct({
  amount: Schema.Finite.check(Schema.isGreaterThan(0))
    .annotate({ description: "Positive amount to convert. Defaults to 1." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  from: CurrencyCode.annotate({ description: "Source currency code (e.g. USD)" }),
  to: Schema.optionalKey(CurrencyCode).annotate({
    description: "Target currency code (e.g. EUR). Omit to return all available target rates.",
  }),
  date: Schema.optionalKey(DateString),
})

export const ConvertOutput = Schema.Struct({
  amount: Schema.Number,
  base: Schema.String,
  date: Schema.String,
  rates: Schema.Record(Schema.String, Schema.Number),
})

const CurrenciesResponse = Schema.Record(Schema.String, Schema.String)

const buildConvertUrl = (input: typeof ConvertInput.Type) => {
  const endpoint = input.date ? `${API_BASE}/${input.date}` : `${API_BASE}/latest`
  const params = new URLSearchParams({
    amount: String(input.amount),
    from: input.from.toUpperCase(),
  })
  if (input.to !== undefined) params.set("to", input.to.toUpperCase())
  return `${endpoint}?${params.toString()}`
}

const fetchSchema = <A>(
  http: HttpClient.HttpClient,
  url: string,
  decode: (body: unknown) => Effect.Effect<A, unknown>,
  label: string,
) =>
  http.execute(HttpClientRequest.get(url)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.json),
    Effect.flatMap(decode),
    Effect.timeout(TIMEOUT),
    Effect.mapError((error) => new ToolFailure({ message: `Failed to fetch ${label} from Frankfurter`, error })),
  )

export const Plugin = {
  id: "opencode.tool.currency",
  effect: Effect.fn("CurrencyTool.Plugin")(function* (ctx: Context) {
    const permission = yield* Permission.Service
    const flags = yield* Flag.Service
    const http = yield* HttpClient.HttpClient
    const enabled = () => flags.current().currency.enabled

    yield* ctx.tool.transform((editor) => {
      if (!enabled()) return

      editor.add({
        name: currenciesToolName,
        options: { codemode: false },
        description: "List supported ISO 4217 currency codes and full names from the Frankfurter API.",
        input: CurrenciesInput,
        output: CurrenciesOutput,
        execute: (_input, context) =>
          Effect.gen(function* () {
            yield* permission
              .assert({
                action: currenciesToolName,
                resources: ["*"],
                ...Permission.invocation(context),
              })
              .pipe(Effect.mapError((error) => new ToolFailure({ message: "Permission denied", error })))

            const currencies = yield* fetchSchema(
              http,
              `${API_BASE}/currencies`,
              Schema.decodeUnknownEffect(CurrenciesResponse),
              "currencies",
            )
            return {
              output: { currencies },
              content: `Supported currencies: ${Object.keys(currencies).length}`,
              metadata: { count: Object.keys(currencies).length },
            }
          }),
      })

      editor.add({
        name: convertToolName,
        options: { codemode: false },
        description:
          "Convert an amount between currencies or fetch latest/historical exchange rates from the Frankfurter API.",
        input: ConvertInput,
        output: ConvertOutput,
        execute: (input, context) =>
          Effect.gen(function* () {
            const from = input.from.toUpperCase()
            const resource = input.to ? `${from}->${input.to.toUpperCase()}` : from
            yield* permission
              .assert({
                action: convertToolName,
                resources: [resource],
                ...Permission.invocation(context),
              })
              .pipe(Effect.mapError((error) => new ToolFailure({ message: "Permission denied", error })))

            const result = yield* fetchSchema(
              http,
              buildConvertUrl(input),
              Schema.decodeUnknownEffect(ConvertOutput),
              "exchange rates",
            )
            const summary = Object.entries(result.rates)
              .map(([code, value]) => `${value} ${code}`)
              .join(", ")
            return {
              output: result,
              content: `${result.amount} ${result.base} (${result.date}): ${summary}`,
              metadata: result,
            }
          }),
      })
    })
  }),
}

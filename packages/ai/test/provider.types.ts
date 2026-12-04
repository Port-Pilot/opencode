import { Config } from "effect"
import type { ImageModel } from "../src/image.js"
import { OpenAIChat } from "../src/protocols/openai-chat.js"
import { Provider } from "../src/provider.js"
import { Anthropic } from "../src/providers/anthropic.js"
import * as Azure from "../src/providers/azure.js"
import { DeepSeek } from "../src/providers/deepseek.js"
import * as OpenAI from "../src/providers/openai.js"
import type { LanguageModel } from "../src/schema/index.js"

const configApiKey = Config.Redacted("OPENAI_API_KEY")

const local = Provider.make({
  id: "local",
  baseURL: "http://localhost:8080/v1",
  auth: Provider.apiKey("LOCAL_API_KEY"),
  apis: { language: OpenAIChat.api },
})

const chat: LanguageModel = local().model("m")
local({ apiKey: "key" }).model("m", { api: "chat-completions" })
local({ apiKey: configApiKey, headers: { "x-source": "test" }, providerOptions: { temperature: 1 } }).model("m")
local({ apiKey: false }).model("m")

// @ts-expect-error a provider's settings take only the keys it declares; other options go in `providerOptions`.
local({ temperature: 1 })

// @ts-expect-error `baseURL` is the setting's name.
OpenAI.openai({ baseUrl: "https://proxy.test/v1" })

// @ts-expect-error `apiKey` is the setting's name.
OpenAI.openai({ api_key: "sk-test" })

// @ts-expect-error an index signature on the provider options doesn't open the settings.
Anthropic.anthropic({ baseUrl: "https://proxy.test/v1" })

// @ts-expect-error providers made from data take only the keys they declare.
DeepSeek.deepseek({ apiKeys: "sk-test" })

OpenAI.openai({ reasoningEffort: "high", providerOptions: { custom: true } })
Anthropic.anthropic({ authToken: "token", providerOptions: { custom: true } })
DeepSeek.deepseek({ reasoningEffort: "high", providerOptions: { custom: true } })

// Package paths take settings from config files, where any other key is a provider option.
OpenAI.model("gpt-5.4", { custom: true })
Anthropic.model("claude-sonnet-4-5", { custom: true })
DeepSeek.model("deepseek-chat", { custom: true })

// @ts-expect-error the provider serves no API of that name.
local().model("m", { api: "responses" })

// @ts-expect-error apiKey only accepts string, Redacted<string>, Config<string | Redacted<string>>, or false.
local({ apiKey: true })

const image: ImageModel = OpenAI.openai().model("gpt-image-2", { api: "openai-images" })
OpenAI.openai({ organization: "org", queryParams: { a: "b" } }).model("gpt-5.4", { api: "chat-completions" })

OpenAI.model("gpt-5.4", { apiKey: "sk-test", reasoningEffort: "high" })
OpenAI.model("gpt-5.4", { apiKey: false, baseURL: "http://localhost:8080/v1" })

// @ts-expect-error apiKey only accepts a string or false.
OpenAI.model("gpt-5.4", { apiKey: 123 })

// @ts-expect-error Azure requires at least one of `resourceName` or `baseURL`.
Azure.model("deployment")
Azure.model("deployment", { apiKey: "azure-key", resourceName: "resource" })

export { chat, image }

import { SeedanceVideo, VOLCENGINE_BASE_URL } from "../protocols/seedance-video.js"
import { Provider } from "../provider.js"

export type Settings = Provider.Settings & {
  readonly apiKey?: string | false
  readonly baseURL?: string
}

export type { SeedanceVideoOptions } from "../protocols/seedance-video.js"

export const volcengine = Provider.make({
  id: "volcengine",
  baseURL: VOLCENGINE_BASE_URL,
  auth: Provider.apiKey("ARK_API_KEY"),
  apis: { video: SeedanceVideo.api },
})

export * as Volcengine from "./volcengine.js"

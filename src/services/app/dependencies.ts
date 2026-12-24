import { createFluxImageClient } from "../image/flux-client.js"
import { createOpenAIJsonChatClient } from "../openai/json-chat-client.js"
import { createOpenAIContentClient } from "../openai/openai-client.js"
import { createLiturgicalSourceClient } from "../liturgy/liturgical-source.js"
import { createPrayerCycleSourceClient } from "../prayers/prayer-cycle-source.js"
import { createPlaywrightHtmlRenderClient } from "../render/index.js"
import { createConfiguredAdapters } from "../publishing/index.js"
import { loadRuntimeConfig, type RuntimeConfig } from "../../config/runtime-config.js"
import { ApplicationService, type ApplicationServiceDependencies } from "./application-service.js"

export function createDefaultApplicationDependencies(
  runtimeConfig: RuntimeConfig = loadRuntimeConfig(),
  overrides: Partial<ApplicationServiceDependencies> = {}
): ApplicationServiceDependencies {
  return {
    runtimeConfig,
    adapters: createConfiguredAdapters(process.env),
    imageClient:
      runtimeConfig.fluxApiBaseUrl === ""
        ? undefined
        : createFluxImageClient({
            apiBaseUrl: runtimeConfig.fluxApiBaseUrl,
            apiKey: runtimeConfig.fluxApiKey,
            generatePath: runtimeConfig.fluxApiGeneratePath
          }),
    modelClient:
      runtimeConfig.openAiApiKey === ""
        ? undefined
        : createOpenAIContentClient(runtimeConfig.openAiApiKey),
    chatModelClient:
      runtimeConfig.openAiApiKey === ""
        ? undefined
        : createOpenAIJsonChatClient(runtimeConfig.openAiApiKey),
    liturgicalSourceClient: createLiturgicalSourceClient(),
    prayerCycleSourceClient: createPrayerCycleSourceClient(),
    pageRenderClient: createPlaywrightHtmlRenderClient(),
    ...overrides
  }
}

export function createApplicationService(
  runtimeConfig: RuntimeConfig = loadRuntimeConfig(),
  overrides: Partial<ApplicationServiceDependencies> = {}
): ApplicationService {
  return new ApplicationService(createDefaultApplicationDependencies(runtimeConfig, overrides))
}

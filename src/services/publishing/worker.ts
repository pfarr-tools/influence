import { setTimeout as sleep } from "node:timers/promises"

import type { RuntimeConfig } from "../../config/runtime-config.js"
import { createConfiguredAdapters, PublishingService } from "./index.js"
import { notifyPublicationWebhook } from "./publication-webhook.js"
import type { PublicationJob } from "./types.js"

export async function runPublicationWorkerTick(
  runtimeConfig: RuntimeConfig,
  now = new Date()
): Promise<PublicationJob[]> {
  const service = new PublishingService(runtimeConfig.outputDir, createConfiguredAdapters())
  const jobs = await service.runDue(now)
  const published = jobs.filter((job) => job.status === "published" && job.platform !== "blog")
  if (runtimeConfig.webhookUrl && published.length > 0) {
    await notifyPublicationWebhook(runtimeConfig.webhookUrl, runtimeConfig.webhookSecret ?? "", published)
  }
  return jobs
}

export interface PublicationWorkerOptions {
  runtimeConfig: RuntimeConfig
  intervalSeconds: number
  signal?: AbortSignal
  maxTicks?: number
  onTick?: (tick: { at: string; jobs: PublicationJob[]; error?: string }) => void
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Durable long-running scheduler loop with lease-protected idempotent job execution. */
export async function runPublicationWorker(options: PublicationWorkerOptions): Promise<void> {
  const sleepImpl = options.sleepImpl ?? (async (ms, signal) => {
    if (!signal) {
      await sleep(ms)
      return
    }
    try {
      await sleep(ms, undefined, { signal })
    } catch (error) {
      if ((error as { name?: string }).name !== "AbortError") throw error
    }
  })
  let tickCount = 0
  while (!options.signal?.aborted) {
    try {
      const jobs = await runPublicationWorkerTick(options.runtimeConfig, new Date())
      options.onTick?.({ at: new Date().toISOString(), jobs })
    } catch (error) {
      options.onTick?.({
        at: new Date().toISOString(),
        jobs: [],
        error: error instanceof Error ? error.message : String(error)
      })
    }
    tickCount += 1
    if (options.maxTicks && tickCount >= options.maxTicks) break
    await sleepImpl(Math.max(1, options.intervalSeconds) * 1000, options.signal)
  }
}

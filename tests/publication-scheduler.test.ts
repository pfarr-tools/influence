import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { loadRuntimeConfig, type RuntimeConfig } from "../src/config/runtime-config.js"
import { createApplicationService } from "../src/services/app/dependencies.js"
import type { PublicationAdapter, PublicationPayload, PublicationResult } from "../src/services/publishing/types.js"

const fixturePath = join(process.cwd(), "tests/fixtures/content-plan.json")

class SlowMastodonAdapter implements PublicationAdapter {
  platform = "mastodon" as const
  calls = 0
  async publish(payload: PublicationPayload): Promise<PublicationResult> {
    this.calls++
    await new Promise((resolve) => setTimeout(resolve, 25))
    return { remoteId: `remote-${payload.job.id}`, remoteUrl: "https://social.example/post/1", metadata: { ok: true } }
  }
}

describe("publication scheduler durability, leases, reschedule and cancel", () => {
  let tempDir: string
  let runtimeConfig: RuntimeConfig
  let adapter: SlowMastodonAdapter

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "influence-scheduler-"))
    await cp(fixturePath, join(tempDir, "content-plan.json"))
    runtimeConfig = {
      ...loadRuntimeConfig(),
      calendarPath: join(tempDir, "content-plan.json"),
      outputDir: join(tempDir, "content"),
      stateDir: join(tempDir, "state"),
      tokenStorePath: join(tempDir, "runtime/tokens.json"),
      publicationPlatforms: "mastodon",
      publicationDefaultTime: "08:00",
      publicationTimezone: "Europe/Berlin",
      webhookUrl: "",
      mcpEnabled: false,
      blogEnabled: false,
      reviewBasicAuthUser: "",
      reviewBasicAuthPassword: "",
      assetUrlSecret: ""
    }
    adapter = new SlowMastodonAdapter()
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  function createApp() {
    return createApplicationService(runtimeConfig, {
      adapters: new Map([["mastodon", adapter]]),
      imageClient: undefined,
      modelClient: undefined,
      chatModelClient: undefined,
      prayerCycleSourceClient: undefined,
      pageRenderClient: { async renderHtmlDocument() { return { overflowRegions: [] } } }
    })
  }

  async function createApprovedSocialPost(app: ReturnType<typeof createApplicationService>) {
    const created = await app.createIdea({ weekDate: "2026-08-10", date: "2026-08-11", rubric: "Test", title: "Scheduler", social: true })
    const postId = created.post.postId
    const updated = await app.updatePost(postId, {
      title: "Scheduler Titel",
      mainMessage: "Kernbotschaft",
      audience: "Alle",
      facebookHeadline: "Headline",
      facebookText: "Facebook Text",
      instagramCaption: "Instagram Text",
      mastodonText: "Mastodon Text",
      blueskyText: "Bluesky Text",
      storySlides: ["Slide eins"],
      reelHook: "Hook",
      reelScript: "Skript",
      visualConcept: "Konzept",
      fluxPrompt: "Calm landscape, no text, no letters",
      altText: "Alt-Text"
    }, created.contentRevision ?? undefined)
    const qa = await app.runQaPost(postId)
    expect(qa.errors).toEqual([])
    await app.approvePost(postId)
    return { postId, revision: updated.contentRevision }
  }

  it("runs a due job exactly once across competing workers and handles missed jobs", async () => {
    const app = createApp()
    const { postId } = await createApprovedSocialPost(app)
    const approval = await app.approvePublication(postId, { platforms: ["mastodon"] })
    const scheduled = approval.scheduled[0]!
    expect(scheduled.status).toBe("scheduled")
    await writeFile(join(runtimeConfig.outputDir, "2026-08-11", postId, "render-results.json"), JSON.stringify({
      renders: [{ format: "facebook-mastodon", image_path: "render.jpg", page_index: 0 }]
    }))
    const dueAt = new Date(Date.parse(scheduled.scheduledAt!) + 5 * 60_000)
    // Before due time nothing executes.
    expect(await app.runDueJobs({ now: new Date(Date.parse(scheduled.scheduledAt!) - 60_000).toISOString(), notifyWebhook: false })).toEqual([])
    expect(adapter.calls).toBe(0)
    // Two competing workers scan the same overdue job concurrently; lease allows only one execution.
    const [left, right] = await Promise.all([
      app.runDueJobs({ now: dueAt.toISOString(), notifyWebhook: false }),
      createApp().runDueJobs({ now: dueAt.toISOString(), notifyWebhook: false })
    ])
    expect(adapter.calls).toBe(1)
    const all = [...left, ...right]
    expect(all.filter((job) => job.status === "published")).toHaveLength(1)
    const archived = await app.listJobs({ postId, includeArchived: true })
    expect(archived.items).toHaveLength(1)
    expect(archived.items[0]!.status).toBe("published")
    expect(archived.items[0]!.publishedAt).toBeTruthy()
  })

  it("reschedules and cancels queued jobs without executing them", async () => {
    const app = createApp()
    const { postId } = await createApprovedSocialPost(app)
    const approval = await app.approvePublication(postId, { platforms: ["mastodon"] })
    const original = await app.getJob(approval.scheduled[0]!.jobId)
    const future = "2030-01-01T09:00:00.000Z"
    const rescheduled = await app.rescheduleJob(original.id, future)
    expect(rescheduled.scheduledAt).toBe(future)
    expect(rescheduled.status).toBe("scheduled")
    // Old due time no longer executes.
    expect(await app.runDueJobs({ now: original.scheduledAt!, notifyWebhook: false })).toEqual([])
    expect(adapter.calls).toBe(0)
    const cancelled = await app.cancelJob(original.id, true)
    expect(cancelled.removed).toBe(true)
    expect((await app.listJobs({ postId })).items).toHaveLength(0)
    await expect(app.cancelJob(original.id, false)).rejects.toThrow(/confirm/i)
  })
})

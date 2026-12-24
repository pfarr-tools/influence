import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import sharp from "sharp"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { loadRuntimeConfig, type RuntimeConfig } from "../src/config/runtime-config.js"
import { createApplicationService } from "../src/services/app/dependencies.js"
import { loadBlogConfig } from "../src/services/blog/blog-config.js"
import { BlogPublicationAdapter } from "../src/services/publishing/blog-adapter.js"
import { PublicationJobStore } from "../src/services/publishing/job-store.js"
import { DryRunPublicationAdapter } from "../src/services/publishing/adapters.js"

const execFileAsync = promisify(execFile)
const fixturePath = join(process.cwd(), "tests/fixtures/content-plan.json")

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } })
  return result.stdout
}

async function initRemote(root: string): Promise<string> {
  const bare = join(root, "site.git")
  const seed = join(root, "seed")
  await git(root, ["init", "--bare", "--initial-branch=main", bare])
  await git(root, ["clone", bare, seed])
  await git(seed, ["config", "user.name", "Seed"])
  await git(seed, ["config", "user.email", "seed@example.org"])
  await writeFile(join(seed, "README.md"), "# Site\n")
  await git(seed, ["add", "README.md"])
  await git(seed, ["commit", "-m", "Initial site"])
  await git(seed, ["push", "origin", "main"])
  return bare
}

describe("blog scheduling and publication workflow through ApplicationService", () => {
  let tempDir: string
  let bare: string
  let runtimeConfig: RuntimeConfig
  let app: ReturnType<typeof createApplicationService>
  let savedEnv: Record<string, string | undefined>

  beforeEach(async () => {
    savedEnv = { ...process.env }
    tempDir = await mkdtemp(join(tmpdir(), "influence-blog-publish-"))
    bare = await initRemote(tempDir)
    const calendarPath = join(tempDir, "content-plan.json")
    await cp(fixturePath, calendarPath)
    const env = {
      BLOG_ENABLED: "true",
      BLOG_BASE_URL: "https://site.example",
      BLOG_GIT_REMOTE: bare,
      BLOG_GIT_BRANCH: "main",
      BLOG_CONTENT_DIR: "src/posts",
      BLOG_ASSETS_DIR: "src/assets/blog",
      BLOG_POST_PATH_TEMPLATE: "{{year}}/{{slug}}.md",
      BLOG_URL_TEMPLATE: "{{baseUrl}}/artikel/{{slug}}/",
      BLOG_AUTHOR_NAME: "Influence Test",
      BLOG_AUTHOR_EMAIL: "influence@example.org",
      BLOG_VERIFY_MODE: "manual",
      BLOG_WORKTREE_ROOT: join(tempDir, "worktrees"),
      BLOG_MAPPING_PATH: join(tempDir, "blog-state.json"),
      PUBLICATION_DEFAULT_TIME_BLOG: "08:00"
    }
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    const config = loadBlogConfig(env)!
    runtimeConfig = {
      ...loadRuntimeConfig(),
      calendarPath,
      outputDir: join(tempDir, "content"),
      stateDir: join(tempDir, "state"),
      tokenStorePath: join(tempDir, "runtime/tokens.json"),
      publicationPlatforms: "facebook,instagram,mastodon,blog",
      publicationDefaultTime: "08:00",
      publicationTimezone: "Europe/Berlin",
      webhookUrl: "",
      mcpEnabled: false,
      blogEnabled: true,
      reviewBasicAuthUser: "",
      reviewBasicAuthPassword: "",
      assetUrlSecret: ""
    }
    const adapter = new BlogPublicationAdapter(config, runtimeConfig.stateDir!, runtimeConfig.outputDir)
    app = createApplicationService(runtimeConfig, {
      adapters: new Map([["blog", adapter]]),
      imageClient: undefined,
      modelClient: undefined,
      chatModelClient: undefined,
      prayerCycleSourceClient: undefined,
      pageRenderClient: { async renderHtmlDocument() { return { overflowRegions: [] } } }
    })
  })

  afterEach(async () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("BLOG_") || key.startsWith("PUBLICATION_DEFAULT_TIME_BLOG")) {
        if (savedEnv[key] === undefined) delete process.env[key]
        else process.env[key] = savedEnv[key]
      }
    }
    await rm(tempDir, { recursive: true, force: true })
  })

  async function createApprovedBlogPost(title: string, slug: string) {
    const created = await app.createIdea({
      weekDate: "2026-08-10",
      date: "2026-08-11",
      rubric: "Blog",
      title,
      blog: true,
      social: false,
      slug,
      author: "Autorin",
      blogExcerpt: "Auszug"
    })
    const postId = created.post.postId
    const png = await sharp({ create: { width: 600, height: 600, channels: 4, background: { r: 10, g: 80, b: 160, alpha: 1 } } }).png().toBuffer()
    const uploaded = await app.uploadAsset(postId, {
      assetKind: "background-4x5",
      fileName: "foto.png",
      mimeType: "image/png",
      base64: png.toString("base64"),
      imageCredits: "Redaktion",
      isAi: false
    })
    const updated = await app.updateBlog(postId, {
      title,
      slug,
      excerpt: "Auszug",
      body: "Ein ausführlicher Artikel.\n\n![Foto](assets/background-4x5.webp)",
      author: "Autorin",
      publication_date: "2026-08-11",
      categories: ["Gemeinde"],
      tags: ["test"],
      media: [{ path: "assets/background-4x5.webp", alt_text: "Blaue Fläche", credit: "Foto: Redaktion", role: "lead" }],
      sources: [{ title: "Quelle", url: "https://example.org/quelle" }]
    }, undefined, uploaded.contentRevision)
    expect(updated.content.blog?.title).toBe(title)
    const qa = await app.runQaPost(postId)
    expect(qa.errors).toEqual([])
    expect(qa.readyForApproval).toBe(true)
    const approved = await app.approvePost(postId)
    expect(approved.status).toBe("freigegeben")
    return { postId, content: updated.content, revision: approved.contentRevision }
  }

  it("keeps future blog jobs out of Git, pushes once at due time, tracks deployment truthfully, and supports manual confirmation", async () => {
    const { postId } = await createApprovedBlogPost("Herbstbericht", "herbstbericht")
    const preview = await app.previewPublication(postId, "blog")
    expect(preview.dryRun).toBe(true)
    expect((preview.blog as { articlePath?: string }).articlePath).toBe("src/posts/2026/herbstbericht.md")
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("1")

    const approval = await app.approvePublication(postId, { platforms: ["blog"] })
    expect(approval.publicationApproved).toBe(true)
    const job = approval.scheduled[0]!
    expect(job.platform).toBe("blog")
    expect(job.status).toBe("scheduled")
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("1")

    // Before due time, nothing is pushed.
    const early = await app.runDueJobs({ now: job.scheduledAt!.replace(/T.*/, "T00:00:00.000Z"), notifyWebhook: false })
    expect(early).toEqual([])
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("1")

    // Due job pushes one atomic commit; manual verify mode reports build_pending instead of falsely published.
    const due = await app.runDueJobs({ now: new Date(Date.parse(job.scheduledAt!) + 60_000).toISOString(), notifyWebhook: false })
    expect(due).toHaveLength(1)
    const pushed = due[0]!
    expect(pushed.status).toBe("build_pending")
    expect(pushed.phase).toBe("build_pending")
    expect(pushed.commitSha).toMatch(/^[a-f0-9]{40}$/)
    expect(pushed.permalink).toBe("https://site.example/artikel/herbstbericht/")
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")
    const files = (await git(tempDir, ["--git-dir", bare, "ls-tree", "-r", "--name-only", "main"])).trim().split("\n")
    expect(files).toContain("src/posts/2026/herbstbericht.md")
    expect(files).toContain("src/assets/blog/herbstbericht/background-4x5.webp")

    // Reconciling in manual mode keeps pending; no duplicate commit is produced.
    const reconciled = await app.reconcileDeployments()
    expect(reconciled[0]!.status).toBe("build_pending")
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")

    // Manual confirmation records reason and archives job.
    const confirmed = await app.markPublishedManual(pushed.id, "Live-Seite manuell geprüft")
    expect(confirmed.status).toBe("published")
    expect((await app.getDeploymentStatus(pushed.id)).deployment).toMatchObject({ status: "deployed" })
    const active = await new PublicationJobStore(runtimeConfig.outputDir).list()
    expect(active).toEqual([])
    const feed = await app.getPublishedFeed()
    expect(feed.posts.some((post) => post.id === postId)).toBe(false)
  })

  it("reopening a published article requires explicit allowUpdate and explicit publication approval", async () => {
    const { postId } = await createApprovedBlogPost("Updatebericht", "updatebericht")
    const approval = await app.approvePublication(postId, { platforms: ["blog"] })
    const job = approval.scheduled[0]!
    const due = await app.runDueJobs({ now: new Date(Date.parse(job.scheduledAt!) + 60_000).toISOString(), notifyWebhook: false })
    await app.markPublishedManual(due[0]!.id, "verifiziert")
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")

    const current = await app.getPost(postId)
    await app.updateBlog(postId, { body: "Aktualisierte Fassung." }, undefined, current.contentRevision ?? undefined)
    await expect(app.schedulePublication({ postId, platform: "blog", at: "2026-08-11T09:00:00+02:00" }))
      .rejects.toThrow(/freigeben|freigegeben/i)
    const qa = await app.runQaPost(postId)
    expect(qa.readyForApproval).toBe(true)
    await app.approvePost(postId)
    // Approval is explicit; without allowUpdate the service refuses overwriting an already-published article.
    await app.approvePublication(postId, { platforms: [] })
    await expect(app.schedulePublication({ postId, platform: "blog", at: "2026-08-11T09:00:00+02:00" }))
      .rejects.toThrow(/bereits veröffentlicht|allowUpdate/i)
    const updatedJob = await app.schedulePublication({ postId, platform: "blog", at: "2026-08-11T09:00:00+02:00", allowUpdate: true })
    expect(updatedJob.status).toBe("scheduled")
    const updatedDue = await app.runDueJobs({ now: new Date(Date.parse(updatedJob.scheduledAt!) + 60_000).toISOString(), notifyWebhook: false })
    expect(updatedDue[0]!.commitSha).toBeTruthy()
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("3")
    const article = await git(tempDir, ["--git-dir", bare, "show", "main:src/posts/2026/updatebericht.md"])
    expect(article).toContain("Aktualisierte Fassung.")
  })


  it("supports an explicit social dependency on successful blog deployment and substitutes the article URL", async () => {
    const { postId, revision } = await createApprovedBlogPost("Abhängigkeitsbericht", "abhaengigkeitsbericht")
    const updated = await app.updatePost(postId, {
      altText: "Alt-Text",
      visualConcept: "Ruhiges Konzept",
      fluxPrompt: "landscape, no text, no letters",
      facebookHeadline: "Headline",
      facebookText: "Facebook-Text",
      instagramCaption: "Instagram-Text",
      mastodonText: "Zum Artikel: {{article_url}}",
      blueskyText: "Bluesky-Text",
      channels: { social: true, blog: true }
    }, revision)
    const qa = await app.runQaPost(postId)
    expect(qa.readyForApproval).toBe(true)
    await app.approvePost(postId)
    const config = loadBlogConfig()!
    const adapter = new BlogPublicationAdapter(config, runtimeConfig.stateDir!, runtimeConfig.outputDir)
    app = createApplicationService(runtimeConfig, {
      adapters: new Map([["blog", adapter], ["mastodon", new DryRunPublicationAdapter("mastodon")]]),
      imageClient: undefined,
      modelClient: undefined,
      chatModelClient: undefined,
      prayerCycleSourceClient: undefined,
      pageRenderClient: { async renderHtmlDocument() { return { overflowRegions: [] } } }
    })
    const approval = await app.approvePublication(postId, { platforms: ["blog", "mastodon"] })
    expect(approval.scheduled.map((entry) => entry.platform).sort()).toEqual(["blog", "mastodon"])
    // Replace mastodon job with dependent text placeholder if the original content was saved before schedule.
    const jobs = await new PublicationJobStore(runtimeConfig.outputDir).list()
    const blogJob = jobs.find((job) => job.platform === "blog")!
    const mastodonJob = jobs.find((job) => job.platform === "mastodon")!
    await new PublicationJobStore(runtimeConfig.outputDir).save({
      ...mastodonJob,
      text: "Zum Artikel: {{article_url}}",
      dependsOnBlogDeployment: true
    })
    await writeFile(join(runtimeConfig.outputDir, "2026-08-11", postId, "render-results.json"), JSON.stringify({
      renders: [{ format: "facebook-mastodon", image_path: "assets/background-4x5.webp", page_index: 0 }]
    }))
    const dueTime = new Date(Date.parse(blogJob.scheduledAt!) + 60_000).toISOString()
    const firstTick = await app.runDueJobs({ now: dueTime, notifyWebhook: false })
    expect(firstTick.find((job) => job.platform === "blog")?.status).toBe("build_pending")
    const waiting = (await new PublicationJobStore(runtimeConfig.outputDir).get(mastodonJob.id))!
    expect(waiting.status).toBe("scheduled")
    expect(waiting.phase).toBe("waiting_dependency")
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")

    const pushedBlog = await app.markPublishedManual(firstTick.find((job) => job.platform === "blog")!.id, "Live-seite geprüft")
    expect(pushedBlog.permalink).toBe("https://site.example/artikel/abhaengigkeitsbericht/")
    const secondTick = await app.runDueJobs({ now: dueTime, notifyWebhook: false })
    const publishedSocial = secondTick.find((job) => job.platform === "mastodon")!
    expect(publishedSocial.status).toBe("published")
    expect(publishedSocial.text).toBe("Zum Artikel: https://site.example/artikel/abhaengigkeitsbericht/")
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")
    void updated
  })

  it("invalidates approval and queued blog jobs when content changes", async () => {
    const { postId, revision } = await createApprovedBlogPost("Änderungsbericht", "aenderungsbericht")
    const approval = await app.approvePublication(postId, { platforms: ["blog"] })
    expect(approval.scheduled).toHaveLength(1)
    expect((await app.listJobs({ postId })).items).toHaveLength(1)
    await app.updateBlog(postId, { body: "Doch noch geändert." }, undefined, revision)
    expect((await app.getPostStatus(postId)).publicationApproved).toBe(false)
    expect((await app.listJobs({ postId })).items).toHaveLength(0)
  })

  it("retries a failed build stage without creating duplicate commits and reports failure truthfully", async () => {
    let state: Record<string, unknown> = { status: "pending" }
    const statusServer = createServer((request, response) => {
      if (request.url?.startsWith("/status")) {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(state))
        return
      }
      response.writeHead(404); response.end()
    })
    await new Promise<void>((resolve) => statusServer.listen(0, "127.0.0.1", resolve))
    const port = (statusServer.address() as { port: number }).port
    try {
      const env = { ...process.env, BLOG_VERIFY_MODE: "status", BLOG_BUILD_STATUS_URL: `http://127.0.0.1:${port}/status?commit={{commitSha}}` }
      Object.assign(process.env, env)
      const config = loadBlogConfig(env)!
      const adapter = new BlogPublicationAdapter(config, runtimeConfig.stateDir!, runtimeConfig.outputDir)
      app = createApplicationService(runtimeConfig, {
        adapters: new Map([["blog", adapter]]),
        imageClient: undefined,
        modelClient: undefined,
        chatModelClient: undefined,
        prayerCycleSourceClient: undefined,
        pageRenderClient: { async renderHtmlDocument() { return { overflowRegions: [] } } }
      })
      const { postId } = await createApprovedBlogPost("Buildbericht", "buildbericht")
      const approval = await app.approvePublication(postId, { platforms: ["blog"] })
      const job = approval.scheduled[0]!
      const due = await app.runDueJobs({ now: new Date(Date.parse(job.scheduledAt!) + 60_000).toISOString(), notifyWebhook: false })
      const pushed = due[0]!
      expect(pushed.status).toBe("build_pending")
      expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")

      state = { status: "failure", commitSha: pushed.commitSha, message: "Eleventy build failed" }
      const [failed] = await app.reconcileDeployments()
      expect(failed!.status).toBe("build_failed")
      expect(failed!.lastError).toContain("Eleventy build failed")

      state = { status: "success", commitSha: pushed.commitSha }
      const retried = await app.retryDeployment(pushed.id)
      expect(retried.status).toBe("published")
      expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")
    } finally {
      await new Promise<void>((resolve) => statusServer.close(() => resolve()))
    }
  })
})

import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { loadBlogConfig } from "../src/services/blog/blog-config.js"
import { mapBlogArticle } from "../src/services/blog/blog-mapping.js"
import { BlogCollisionError, BlogGitPublisher } from "../src/services/blog/git-blog.js"
import { contentPackageSchema } from "../src/services/content/content-schema.js"

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } })
  return result.stdout
}

async function initRemote(root: string): Promise<{ bare: string; seed: string }> {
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
  return { bare, seed }
}

function blogContent(body = "Erster Absatz.") {
  return contentPackageSchema.parse({
    id: "post-0100",
    status: "freigegeben",
    needs_input: false,
    source: { calendar_post_id: "post-0100", date: "2026-10-01", rubric: "Blog", liturgical_source: "" },
    editorial_core: { title: "Blog", main_message: "Kurz", audience: "Alle", tone: ["klar"], source_notes: [] },
    platforms: {
      facebook: { text: "", headline: "" },
      instagram: { caption: "", carousel: [] },
      mastodon: { text: "" },
      bluesky: { text: "" },
      story: { slides: [] },
      reel: { hook: "", script: "", shots: [], duration_seconds: 0 }
    },
    visual: { concept: "", flux_prompt: "", negative_prompt: "text", formats: ["4:5"], alt_text: "" },
    qa: { warnings: [], approved: true },
    metadata: { model: "manual", generated_at: "2026-10-01T00:00:00Z", prompt_version: "manual", assets: ["assets/lead.webp", "assets/diagram.webp"] },
    channels: { social: false, blog: true },
    blog: {
      title: "Herbstbericht",
      slug: "herbstbericht",
      excerpt: "Ein Bericht",
      body: `${body}\n\n![Lead](assets/lead.webp)`,
      author: "Redaktion",
      publication_date: "2026-10-01",
      categories: ["Gemeinde"],
      tags: ["herbst"],
      media: [
        { path: "assets/lead.webp", alt_text: "Lead-Bild", credit: "Foto: Redaktion", role: "lead" },
        { path: "assets/diagram.webp", alt_text: "Diagramm", credit: "Grafik: Redaktion", role: "inline" }
      ],
      sources: [{ title: "Quelle", url: "https://example.org/quelle" }]
    }
  })
}

describe("Git-backed blog publisher", () => {
  let tempDir: string
  let bare: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "influence-blog-git-"))
    bare = (await initRemote(tempDir)).bare
    await mkdir(join(tempDir, "base", "assets"), { recursive: true })
    await writeFile(join(tempDir, "base", "assets", "lead.webp"), "lead-bytes")
    await writeFile(join(tempDir, "base", "assets", "diagram.webp"), "diagram-bytes")
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  function config(extra: Record<string, string> = {}) {
    return loadBlogConfig({
      BLOG_ENABLED: "true",
      BLOG_BASE_URL: "https://site.example",
      BLOG_GIT_REMOTE: bare,
      BLOG_GIT_BRANCH: "main",
      BLOG_PROFILE: "generic",
      BLOG_CONTENT_DIR: "src/posts",
      BLOG_ASSETS_DIR: "src/assets/blog",
      BLOG_POST_PATH_TEMPLATE: "{{year}}/{{slug}}.md",
      BLOG_URL_TEMPLATE: "{{baseUrl}}/artikel/{{slug}}/",
      BLOG_AUTHOR_NAME: "Influence Test",
      BLOG_AUTHOR_EMAIL: "influence@example.org",
      BLOG_WORKTREE_ROOT: join(tempDir, "worktrees"),
      ...extra
    })!
  }

  it("pushes one atomic commit with article and assets and is idempotent on retry", async () => {
    const cfg = config({ BLOG_VERIFY_MODE: "manual" })
    const publisher = new BlogGitPublisher(cfg, join(tempDir, "state"))
    const mapping = await mapBlogArticle(blogContent(), cfg, join(tempDir, "base"))
    const first = await publisher.publish(mapping)
    expect(first.existingCommit).toBe(false)
    expect(first.commitSha).toMatch(/^[a-f0-9]{40}$/)
    const log = (await git(tempDir, ["--git-dir", bare, "log", "--oneline", "main"])).trim().split("\n")
    expect(log).toHaveLength(2)
    const files = (await git(tempDir, ["--git-dir", bare, "ls-tree", "-r", "--name-only", "main"])).trim().split("\n")
    expect(files).toContain("src/posts/2026/herbstbericht.md")
    expect(files).toContain("src/assets/blog/herbstbericht/lead.webp")
    expect(files).toContain("src/assets/blog/herbstbericht/diagram.webp")
    expect(files).toContain("README.md")
    const article = await git(tempDir, ["--git-dir", bare, "show", "main:src/posts/2026/herbstbericht.md"])
    expect(article).toContain("influence_id")
    expect(article).toContain("influence_revision")
    const commitMessage = await git(tempDir, ["--git-dir", bare, "log", "-1", "--format=%B", "main"])
    expect(commitMessage).toContain("Influence-Article-ID: post-0100")
    expect(commitMessage).toContain("Influence-Revision:")
    expect(article).toContain("![Lead](/src/assets/blog/herbstbericht/lead.webp)")

    // Retry after lost acknowledgement finds the existing commit and creates no duplicate.
    const retry = await publisher.publish(mapping)
    expect(retry.existingCommit).toBe(true)
    expect(retry.commitSha).toBe(first.commitSha)
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")
  })

  it("updates an existing published article only as a new commit with the same stable path", async () => {
    const cfg = config({ BLOG_VERIFY_MODE: "manual" })
    const publisher = new BlogGitPublisher(cfg, join(tempDir, "state"))
    const mapping1 = await mapBlogArticle(blogContent("Version eins."), cfg, join(tempDir, "base"))
    const first = await publisher.publish(mapping1)
    const mapping2 = await mapBlogArticle(blogContent("Version zwei."), cfg, join(tempDir, "base"), {
      existingArticlePath: first.articlePath
    })
    expect(mapping2.articlePath).toBe(mapping1.articlePath)
    const second = await publisher.publish(mapping2)
    expect(second.commitSha).not.toBe(first.commitSha)
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("3")
    const article = await git(tempDir, ["--git-dir", bare, "show", "main:src/posts/2026/herbstbericht.md"])
    expect(article).toContain("Version zwei.")
  })

  it("refuses collisions with unrelated existing articles and assets", async () => {
    const cfg = config({ BLOG_VERIFY_MODE: "manual" })
    const seed = join(tempDir, "seed")
    await mkdir(join(seed, "src/posts/2026"), { recursive: true })
    await writeFile(join(seed, "src/posts/2026/herbstbericht.md"), "---\ninfluence_id: \"other-post\"\n---\nFremd\n")
    await git(seed, ["add", "."])
    await git(seed, ["commit", "-m", "Add unrelated article"])
    await git(seed, ["push", "origin", "main"])
    const publisher = new BlogGitPublisher(cfg, join(tempDir, "state"))
    const mapping = await mapBlogArticle(blogContent(), cfg, join(tempDir, "base"))
    await expect(publisher.publish(mapping)).rejects.toBeInstanceOf(BlogCollisionError)
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("2")
  })

  it("retries non-fast-forward pushes safely and preserves concurrent commits", async () => {
    const cfg = config({ BLOG_VERIFY_MODE: "manual", BLOG_PUSH_RETRIES: "4" })
    const base = join(tempDir, "base")
    const secondBase = join(tempDir, "base2")
    await mkdir(join(secondBase, "assets"), { recursive: true })
    await writeFile(join(secondBase, "assets", "lead.webp"), "lead-bytes")
    await writeFile(join(secondBase, "assets", "diagram.webp"), "diagram-bytes")
    const publisherA = new BlogGitPublisher(cfg, join(tempDir, "state-a"))
    const publisherB = new BlogGitPublisher(cfg, join(tempDir, "state-b"))
    const mappingA = await mapBlogArticle(blogContent("A"), cfg, base)
    const contentB = blogContent("B")
    const mappingB = await mapBlogArticle({
      ...contentB,
      id: "post-0101",
      blog: { ...contentB.blog!, title: "Zweiter Artikel", slug: "zweiter-artikel" }
    }, cfg, secondBase)
    const [resultA, resultB] = await Promise.all([publisherA.publish(mappingA), publisherB.publish(mappingB)])
    expect(resultA.commitSha).not.toBe(resultB.commitSha)
    expect((await git(tempDir, ["--git-dir", bare, "rev-list", "--count", "main"])).trim()).toBe("3")
    const files = (await git(tempDir, ["--git-dir", bare, "ls-tree", "-r", "--name-only", "main"])).trim().split("\n")
    expect(files).toContain("src/posts/2026/herbstbericht.md")
    expect(files).toContain("src/posts/2026/zweiter-artikel.md")
  })

  it("verifies deployment through authenticated status or a live revision marker without false positives", async () => {
    let statusState: Record<string, unknown> = { status: "pending", commitSha: "abc123" }
    let pageBody = "<html><body>no marker yet</body></html>"
    const server = createServer((request, response) => {
      if (request.url?.startsWith("/status")) {
        expect(request.headers.authorization).toBe("Bearer status-secret")
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(statusState))
        return
      }
      if (request.url === "/posts/herbstbericht/") {
        response.writeHead(200, { "content-type": "text/html" })
        response.end(pageBody)
        return
      }
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address() as { port: number }
    const base = `http://127.0.0.1:${address.port}`
    try {
      const statusCfg = config({
        BLOG_BUILD_STATUS_URL: `${base}/status?commit={{commitSha}}`,
        BLOG_BUILD_STATUS_SECRET: "status-secret",
        BLOG_VERIFY_MODE: "status"
      })
      const publisher = new BlogGitPublisher(statusCfg, join(tempDir, "state"))
      const input = { articleId: "post-0100", revision: "rev1", commitSha: "abc123", permalink: `${base}/posts/herbstbericht/` }
      expect((await publisher.verifyDeployment(input)).status).toBe("pending")
      statusState = { status: "success", commitSha: "differentcommit" }
      expect((await publisher.verifyDeployment(input)).status).toBe("pending")
      statusState = { status: "failure", commitSha: "abc123", message: "Build broke" }
      expect((await publisher.verifyDeployment(input)).status).toBe("failed")
      statusState = { status: "success", commitSha: "abc123", url: `${base}/posts/herbstbericht/` }
      expect((await publisher.verifyDeployment(input)).status).toBe("deployed")

      const liveCfg = config({
        BLOG_VERIFY_MODE: "live",
        BLOG_DEPLOY_MARKER_TEMPLATE: 'data-influence-article="{{articleId}}" data-influence-revision="{{revision}}"',
        BLOG_URL_TEMPLATE: "{{baseUrl}}/posts/{{slug}}/"
      })
      const livePublisher = new BlogGitPublisher(liveCfg, join(tempDir, "state"))
      const liveInput = { ...input, permalink: `${base}/posts/herbstbericht/` }
      // No marker: even HTTP 200 is not treated as deployed.
      expect((await livePublisher.verifyDeployment(liveInput)).status).toBe("pending")
      pageBody = `<html><body><article data-influence-article="post-0100" data-influence-revision="rev1"></article></body></html>`
      expect((await livePublisher.verifyDeployment(liveInput)).status).toBe("deployed")
      pageBody = `<html><body><article data-influence-article="other" data-influence-revision="rev1"></article></body></html>`
      expect((await livePublisher.verifyDeployment(liveInput)).status).toBe("pending")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("deduplicates optional explicit build trigger webhooks by commit", async () => {
    let triggerCalls = 0
    const server = createServer((request, response) => {
      expect(request.headers.authorization).toBe("Bearer build-secret")
      triggerCalls++
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address() as { port: number }
    try {
      const cfg = config({
        BLOG_TRIGGER_MODE: "git-webhook+webhook",
        BLOG_BUILD_WEBHOOK_URL: `http://127.0.0.1:${address.port}/build`,
        BLOG_BUILD_WEBHOOK_SECRET: "build-secret",
        BLOG_VERIFY_MODE: "manual"
      })
      const publisher = new BlogGitPublisher(cfg, join(tempDir, "state"))
      const mapping = await mapBlogArticle(blogContent(), cfg, join(tempDir, "base"))
      await publisher.publish(mapping)
      expect(triggerCalls).toBe(1)
      await publisher.publish(mapping)
      expect(triggerCalls).toBe(1)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

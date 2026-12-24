import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { loadCalendarFromFile } from "../src/services/calendar/calendar-service.js"
import { loadBlogConfig } from "../src/services/blog/blog-config.js"
import { mapBlogArticle } from "../src/services/blog/blog-mapping.js"
import { runQaForPost } from "../src/services/content/content-qa.js"
import { contentPackageSchema } from "../src/services/content/content-schema.js"
import {
  approvePublication,
  getContentOutputPaths,
  invalidatePublicationForChangedContent,
  isPublicationApproved
} from "../src/services/content/content-storage.js"
import { computeContentFingerprint } from "../src/services/content/revision.js"
import { withFileLock } from "../src/services/storage/file-lock.js"

const fixturePath = join(process.cwd(), "tests/fixtures/content-plan.json")

describe("locking, revisions, approval binding, and blog mapping", () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "influence-blog-core-"))
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it("serializes concurrent file-lock mutations without losing updates", async () => {
    const target = join(tempDir, "counter.txt")
    await writeFile(target, "0")
    await Promise.all(Array.from({ length: 12 }, () => withFileLock(target, async () => {
      const current = Number(await readFile(target, "utf8"))
      await new Promise((resolve) => setTimeout(resolve, 5))
      await writeFile(target, String(current + 1))
    })))
    expect(await readFile(target, "utf8")).toBe("12")
  })

  it("binds publication approval to content revision and asset bytes", async () => {
    const calendar = await loadCalendarFromFile(fixturePath)
    const post = calendar.wochen.flatMap((week) => week.beitraege).find((entry) => entry.id === "post-0001")!
    const content = contentPackageSchema.parse({
      id: post.id,
      status: "freigegeben",
      needs_input: false,
      source: { calendar_post_id: post.id, date: post.datum, rubric: post.rubrik, liturgical_source: "" },
      editorial_core: { title: "Titel", main_message: "Botschaft", audience: "Alle", tone: ["klar"], source_notes: [] },
      platforms: {
        facebook: { text: "Facebook", headline: "Headline" },
        instagram: { caption: "Insta", carousel: [] },
        mastodon: { text: "Mastodon" },
        bluesky: { text: "Bluesky" },
        story: { slides: [{ text: "Slide" }] },
        reel: { hook: "Hook", script: "Script", shots: [], duration_seconds: 0 }
      },
      visual: { concept: "Konzept", flux_prompt: "no text, letters", negative_prompt: "text", formats: ["4:5"], alt_text: "Alt" },
      qa: { warnings: [], approved: true },
      metadata: { model: "", generated_at: "", prompt_version: "1", assets: ["assets/media.webp"] },
      channels: { social: false, blog: true },
      blog: {
        title: "Ein Blog",
        slug: "ein-blog",
        excerpt: "Kurzbeschreibung",
        body: "Absatz eins.\n\n![Bild](assets/media.webp)",
        author: "Redaktion",
        categories: ["Kirche"],
        tags: ["tag"],
        media: [{ path: "assets/media.webp", alt_text: "Bildbeschreibung", credit: "Foto: Redaktion", role: "lead" }],
        sources: [{ title: "Quelle", url: "https://example.org/source" }]
      }
    })
    const paths = getContentOutputPaths(tempDir, post)
    await mkdir(join(paths.baseDir, "assets"), { recursive: true })
    await writeFile(join(paths.baseDir, "assets/media.webp"), "bytes-v1")
    await writeFile(paths.contentPath, JSON.stringify(content, null, 2))
    const first = await computeContentFingerprint(content, paths.baseDir)
    await approvePublication(paths.publicationApprovalPath, { content, baseDir: paths.baseDir })
    expect(await isPublicationApproved(paths.publicationApprovalPath, first)).toBe(true)
    await writeFile(join(paths.baseDir, "assets/media.webp"), "bytes-v2")
    const second = await computeContentFingerprint(content, paths.baseDir)
    expect(second.filesDigest).not.toBe(first.filesDigest)
    expect(await isPublicationApproved(paths.publicationApprovalPath, second)).toBe(false)
    await invalidatePublicationForChangedContent(tempDir, post)
    expect(await isPublicationApproved(paths.publicationApprovalPath, first)).toBe(false)
  })

  it("maps a blog-only package deterministically to configured paths, URLs, media, and frontmatter", async () => {
    const config = loadBlogConfig({
      BLOG_ENABLED: "true",
      BLOG_BASE_URL: "https://site.example/",
      BLOG_GIT_REMOTE: "git@example.org:site.git",
      BLOG_GIT_BRANCH: "main",
      BLOG_PROFILE: "generic",
      BLOG_CONTENT_DIR: "src/posts",
      BLOG_ASSETS_DIR: "src/assets/blog",
      BLOG_POST_PATH_TEMPLATE: "{{year}}/{{month}}/{{slug}}.md",
      BLOG_URL_TEMPLATE: "{{baseUrl}}/artikel/{{slug}}/",
      BLOG_ASSET_URL_TEMPLATE: "/media/{{relativePath}}",
      BLOG_DEFAULT_AUTHOR: "Standardredaktion",
      BLOG_FRONTMATTER_LAYOUT: "post.njk"
    })!
    expect(config).not.toBeNull()
    const content = contentPackageSchema.parse({
      id: "post-0099",
      status: "freigegeben",
      needs_input: false,
      source: { calendar_post_id: "post-0099", date: "2026-09-15", rubric: "Blog", liturgical_source: "" },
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
      metadata: { model: "manual", generated_at: "2026-09-01T00:00:00Z", prompt_version: "manual", assets: ["assets/lead.webp"] },
      channels: { social: false, blog: true },
      blog: {
        title: "Mein Artikel",
        slug: "mein-artikel",
        excerpt: "Kurztext",
        body: "Einleitung.\n\n![Lead](assets/lead.webp)",
        author: "",
        publication_date: "2026-09-15",
        categories: ["Gemeinde"],
        tags: ["blog", "test"],
        media: [{ path: "assets/lead.webp", alt_text: "Alt", credit: "Foto", role: "lead" }],
        sources: [{ title: "Quelle", url: "https://example.org" }],
        seo: { meta_title: "SEO", meta_description: "Beschreibung" },
        site_metadata: { layout: "article.njk", custom: true }
      }
    })
    const baseDir = tempDir
    await mkdir(join(baseDir, "assets"), { recursive: true })
    await writeFile(join(baseDir, "assets/lead.webp"), "image-bytes")
    const mapping = await mapBlogArticle(content, config, baseDir)
    expect(mapping.articlePath).toBe("src/posts/2026/09/mein-artikel.md")
    expect(mapping.permalink).toBe("https://site.example/artikel/mein-artikel/")
    expect(mapping.assetPaths).toEqual(["src/assets/blog/mein-artikel/lead.webp"])
    const article = mapping.files.find((file) => file.role === "article")!.content.toString("utf8")
    expect(article).toContain('title: "Mein Artikel"')
    expect(article).toContain('influence_id: "post-0099"')
    expect(article).toContain('image: "/media/mein-artikel/lead.webp"')
    expect(article).toContain('layout: "article.njk"')
    expect(article).toContain('custom: true')
    expect(article).toContain("![Lead](/media/mein-artikel/lead.webp)")
    expect(article).toContain('author: "Standardredaktion"')
    const second = await mapBlogArticle(content, config, baseDir)
    expect(second.files.map((file) => [file.path, file.content.toString("base64")]))
      .toEqual(mapping.files.map((file) => [file.path, file.content.toString("base64")]))
  })

  it("maps articles to an Eleventy site contract with co-located media and required frontmatter", async () => {
    const config = loadBlogConfig({
      BLOG_ENABLED: "true",
      BLOG_BASE_URL: "https://blog.example",
      BLOG_GIT_REMOTE: "git@example.org:site.git",
      BLOG_GIT_BRANCH: "main",
      BLOG_CONTENT_DIR: "src/content/posts",
      BLOG_ASSETS_DIR: "src/content/posts",
      BLOG_PROFILE: "eleventy",
      BLOG_POST_PATH_TEMPLATE: "{{slug}}/index.md",
      BLOG_URL_TEMPLATE: "{{baseUrl}}/blog/{{slug}}/",
      BLOG_ASSET_URL_TEMPLATE: "{{fileName}}"
    })!
    const content = contentPackageSchema.parse({
      id: "post-0200",
      status: "freigegeben",
      needs_input: false,
      source: { calendar_post_id: "post-0200", date: "2026-10-05", rubric: "Blog", liturgical_source: "" },
      editorial_core: { title: "Herbst", main_message: "Kernbotschaft", audience: "Alle", tone: ["klar"], source_notes: [] },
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
      metadata: { model: "manual", generated_at: "2026-10-01T00:00:00Z", prompt_version: "manual", assets: ["assets/cover.webp"] },
      channels: { social: false, blog: true },
      blog: {
        title: "Herbstgedanke",
        slug: "herbstgedanke",
        excerpt: "Kurzer Auszug",
        body: "Text.\n\n![Cover](assets/cover.webp)",
        author: "Redaktion",
        publication_date: "2026-10-05",
        tags: ["Gemeinde"],
        media: [{ path: "assets/cover.webp", alt_text: "Herbstblatt", credit: "Foto", role: "lead" }],
        sources: [{ title: "Quelle", url: "https://example.org" }]
      }
    })
    await mkdir(join(tempDir, "assets"), { recursive: true })
    await writeFile(join(tempDir, "assets/cover.webp"), "image")
    const mapping = await mapBlogArticle(content, config, tempDir)
    expect(mapping.articlePath).toBe("src/content/posts/herbstgedanke/index.md")
    expect(mapping.permalink).toBe("https://blog.example/blog/herbstgedanke/")
    expect(mapping.assetPaths).toEqual(["src/content/posts/herbstgedanke/cover.webp"])
    const article = mapping.files.find((file) => file.role === "article")!.content.toString("utf8")
    expect(article).toContain('title: "Herbstgedanke"')
    expect(article).toContain('summary: "Kurzer Auszug"')
    expect(article).toContain('date: "2026-10-05T00:00:00.000Z"')
    expect(article).toContain('source_id: "influence-blog-post-0200"')
    expect(article).toContain('source: "influence-blog"')
    expect(article).toContain("submodule_skip: true")
    expect(article).toContain('cover: "cover.webp"')
    expect(article).toContain('cover_alt: "Herbstblatt"')
    expect(article).toContain('influence_id: "post-0200"')
    expect(article).toContain("![Cover](cover.webp)")
    expect(article).not.toContain("permalink:")
  })

  it("rejects unsafe blog paths and runs blog-only QA without social checks", async () => {
    const calendar = await loadCalendarFromFile(fixturePath)
    const post = calendar.wochen.flatMap((week) => week.beitraege).find((entry) => entry.id === "post-0001")!
    const content = contentPackageSchema.parse({
      id: post.id,
      status: "in Arbeit",
      needs_input: false,
      source: { calendar_post_id: post.id, date: post.datum, rubric: post.rubrik, liturgical_source: "" },
      editorial_core: { title: "Blogtitel", main_message: "", audience: "", tone: ["ruhig"], source_notes: [] },
      platforms: {
        facebook: { text: "", headline: "" },
        instagram: { caption: "", carousel: [] },
        mastodon: { text: "" },
        bluesky: { text: "" },
        story: { slides: [] },
        reel: { hook: "", script: "", shots: [], duration_seconds: 0 }
      },
      visual: { concept: "", flux_prompt: "", negative_prompt: "text", formats: ["4:5"], alt_text: "" },
      qa: { warnings: [], approved: false },
      metadata: { model: "manual", generated_at: "", prompt_version: "1", assets: [] },
      channels: { social: false, blog: true },
      blog: {
        title: "Blogtitel",
        slug: "blogtitel",
        excerpt: "Auszug",
        body: "Text mit [Quelle](https://example.org).",
        author: "Redaktion",
        categories: [],
        tags: [],
        media: [],
        sources: [{ title: "Quelle", url: "https://example.org" }]
      }
    })
    const outputRoot = join(tempDir, "out")
    const paths = getContentOutputPaths(outputRoot, post)
    await mkdir(paths.baseDir, { recursive: true })
    await writeFile(paths.contentPath, JSON.stringify(content, null, 2))
    const qa = await runQaForPost(calendar, post.id, outputRoot)
    expect(qa.readyForApproval).toBe(true)
    expect(qa.errors).toEqual([])

    const config = loadBlogConfig({
      BLOG_ENABLED: "true",
      BLOG_BASE_URL: "https://site.example",
      BLOG_GIT_REMOTE: "https://example.org/site.git",
      BLOG_GIT_BRANCH: "main",
      BLOG_CONTENT_DIR: "src/posts",
      BLOG_ASSETS_DIR: "src/assets",
      BLOG_DEFAULT_AUTHOR: "Redaktion"
    })!
    await expect(mapBlogArticle({
      ...content,
      blog: { ...content.blog!, slug: "../escape" }
    }, config, paths.baseDir, { allowUnapproved: true })).rejects.toThrow(/slug/i)
    await expect(mapBlogArticle({
      ...content,
      blog: { ...content.blog!, media: [{ path: "../secret.webp", alt_text: "x" }] }
    }, config, paths.baseDir, { allowUnapproved: true })).rejects.toThrow(/media/i)
  })
})

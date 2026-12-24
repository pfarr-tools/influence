import { createHash } from "node:crypto"
import { basename, extname, join, normalize, relative } from "node:path"
import { readFile } from "node:fs/promises"

import type { ContentPackage } from "../../domain/content.js"
import { pathExists } from "../content/content-storage.js"
import { computeContentRevision } from "../content/revision.js"
import { isValidBlogSlug, slugifyTitle } from "../content/slug.js"
import type { BlogConfig } from "./blog-config.js"

export interface BlogTargetFile {
  /** Repository-relative safe path. */
  path: string
  content: Buffer
  role: "article" | "asset"
}

export interface BlogArticleMapping {
  articleId: string
  slug: string
  revision: string
  articlePath: string
  permalink: string
  assetPaths: string[]
  files: BlogTargetFile[]
  frontmatter: Record<string, unknown>
}

export class BlogMappingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BlogMappingError"
  }
}

/**
 * Serializes an approved blog payload and referenced local media into a
 * deterministic set of safe, repository-relative files for the configured site.
 */
export async function mapBlogArticle(
  content: ContentPackage,
  config: BlogConfig,
  contentBaseDir: string,
  options: { now?: () => Date; existingArticlePath?: string; allowUnapproved?: boolean } = {}
): Promise<BlogArticleMapping> {
  const blog = content.blog
  if (!blog) throw new BlogMappingError("Content package has no blog payload.")
  if (content.status !== "freigegeben" && !options.allowUnapproved) {
    throw new BlogMappingError(`Content package is "${content.status}" and not approved for publication.`)
  }
  const title = blog.title.trim()
  const slug = blog.slug.trim()
  if (!title) throw new BlogMappingError("Blog title is missing.")
  if (!isValidBlogSlug(slug)) {
    throw new BlogMappingError(`Blog slug "${blog.slug}" is invalid. Use lowercase letters, digits and hyphens.`)
  }
  if (!blog.body.trim()) throw new BlogMappingError("Blog Markdown body is missing.")

  const date = blog.publication_date || content.source.date
  const dateParts = parseDateParts(date)
  const revision = computeContentRevision(content)
  const id = content.id
  const vars = {
    slug,
    id,
    year: dateParts.year,
    month: dateParts.month,
    day: dateParts.day,
    title: slugifyTitle(title) || slug
  }
  const articlePath = options.existingArticlePath
    ? assertSafeRepoPath(options.existingArticlePath)
    : buildArticlePath(config, vars)
  const permalink = renderUrlTemplate(config.urlTemplate, {
    baseUrl: config.baseUrl,
    slug,
    id,
    ...dateParts
  })

  const files: BlogTargetFile[] = []
  const assetPaths: string[] = []
  const usedAssetNames = new Set<string>()
  const mediaMappings = new Map<string, { repoPath: string; urlPath: string; fileName: string }>()

  for (const [index, media] of blog.media.entries()) {
    const sourcePath = media.path.replaceAll("\\", "/").trim()
    if (!sourcePath.startsWith("assets/") || sourcePath.includes("..") || sourcePath.startsWith("/")) {
      throw new BlogMappingError(`Blog media[${index}] must reference a safe assets/ path.`)
    }
    const normalizedSource = normalize(sourcePath).replaceAll("\\", "/")
    const absoluteSource = join(contentBaseDir, normalizedSource)
    const relFromBase = relative(contentBaseDir, absoluteSource).replaceAll("\\", "/")
    if (relFromBase.startsWith("..") || relFromBase.startsWith("/")) {
      throw new BlogMappingError(`Blog media[${index}] escapes the content package directory.`)
    }
    if (!(await pathExists(absoluteSource))) {
      throw new BlogMappingError(`Blog media file "${sourcePath}" is missing.`)
    }
    const extension = extname(normalizedSource).toLowerCase()
    if (![".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"].includes(extension)) {
      throw new BlogMappingError(`Blog media "${sourcePath}" has an unsupported media extension.`)
    }
    const stem = slugifyTitle(basename(normalizedSource, extension)) || `media-${index + 1}`
    let fileName = `${stem}${extension}`
    if (usedAssetNames.has(fileName)) {
      fileName = `${stem}-${index + 1}${extension}`
    }
    usedAssetNames.add(fileName)
    const repoPath = assertSafeRepoPath(`${config.assetsDir}/${slug}/${fileName}`)
    const relativePath = repoPath.slice(`${config.assetsDir}/`.length)
    const urlPath = renderAssetUrlTemplate(config.assetsUrlTemplate, {
      baseUrl: config.baseUrl,
      relativePath,
      repoPath,
      assetsDir: config.assetsDir,
      slug,
      fileName
    })
    mediaMappings.set(sourcePath, { repoPath, urlPath, fileName })
    assetPaths.push(repoPath)
    files.push({
      path: repoPath,
      content: await readFile(absoluteSource),
      role: "asset"
    })
  }

  // Rewrite local package asset references in Markdown to the configured site URLs.
  let body = blog.body.replace(/\r\n/g, "\n")
  for (const [sourcePath, mapping] of mediaMappings) {
    const escaped = escapeRegExp(sourcePath)
    body = body.replace(
      new RegExp(`(?<![\\w/])(?:\\.\\.\\/|\\.\\/|\\/)?${escaped}(?![\\w.-])`, "g"),
      mapping.urlPath
    )
  }

  const author = blog.author.trim() || config.defaultAuthor || ""
  if (!author) {
    throw new BlogMappingError("Blog author is missing and no BLOG_DEFAULT_AUTHOR is configured.")
  }

  const frontmatter = config.profile === "eleventy"
    ? buildEleventyFrontmatter({
        blog,
        content,
        config,
        revision,
        date,
        mediaMappings
      })
    : buildFrontmatter({
        blog,
        content,
        config,
        author,
        revision,
        date,
        permalink,
        assetPaths,
        mediaMappings
      })
  const markdown = `${serializeFrontmatter(frontmatter)}\n${body.replace(/\s*$/, "")}\n`
  files.unshift({
    path: articlePath,
    content: Buffer.from(markdown, "utf8"),
    role: "article"
  })

  return {
    articleId: id,
    slug,
    revision,
    articlePath,
    permalink,
    assetPaths,
    files,
    frontmatter
  }
}

export function buildArticlePath(
  config: Pick<BlogConfig, "contentDir" | "postPathTemplate">,
  vars: Record<string, string>
): string {
  const relativeTemplate = renderTemplate(config.postPathTemplate, vars)
  if (!relativeTemplate.endsWith(".md") && !relativeTemplate.endsWith(".mdx") && !relativeTemplate.endsWith(".markdown")) {
    throw new BlogMappingError("BLOG_POST_PATH_TEMPLATE must resolve to a Markdown file.")
  }
  return assertSafeRepoPath(`${config.contentDir}/${relativeTemplate}`)
}

export function assertSafeRepoPath(value: string): string {
  const normalized = value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")
  if (
    normalized.length === 0 ||
    normalized.includes("\0") ||
    normalized.includes("..") ||
    normalized.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    throw new BlogMappingError(`Unsafe repository path: "${value}"`)
  }
  return normalized
}

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) => {
    const value = vars[key]
    if (value === undefined) throw new BlogMappingError(`Unknown template placeholder "${key}".`)
    return value
  })
}

function renderUrlTemplate(template: string, vars: Record<string, string>): string {
  const rendered = renderTemplate(template, vars).replace(/(?<!:)\/{2,}/g, "/")
  let url: URL
  try {
    url = new URL(rendered)
  } catch {
    throw new BlogMappingError(`BLOG_URL_TEMPLATE produced an invalid URL: "${rendered}"`)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new BlogMappingError("BLOG_URL_TEMPLATE must produce an http(s) URL.")
  }
  return url.toString()
}

function renderAssetUrlTemplate(template: string, vars: Record<string, string>): string {
  const rendered = renderTemplate(template, vars).replace(/(?<!:)\/{2,}/g, "/")
  return rendered
}

function buildEleventyFrontmatter(input: {
  blog: NonNullable<ContentPackage["blog"]>
  content: ContentPackage
  config: BlogConfig
  revision: string
  date: string
  mediaMappings: Map<string, { repoPath: string; urlPath: string; fileName: string }>
}): Record<string, unknown> {
  const { blog, content, config, revision, date, mediaMappings } = input
  const targetMetadata = blog.site_metadata ?? {}
  const leadMedia = blog.media.find((item) => item.role === "lead") ?? blog.media[0]
  const mappedLead = leadMedia
    ? mediaMappings.get(leadMedia.path.replaceAll("\\", "/").trim())
    : undefined
  const tagSet = new Set<string>(["post", "influence"])
  for (const value of [...blog.tags, ...blog.categories]) {
    const trimmed = value.trim()
    if (trimmed) tagSet.add(trimmed)
  }
  const summary = blog.excerpt.trim() || content.editorial_core.main_message.trim() || blog.title.trim()
  const frontmatter: Record<string, unknown> = {
    title: blog.title.trim(),
    summary,
    date: `${date}T00:00:00.000Z`,
    tags: [...tagSet],
    source_id: `influence-blog-${content.id}`,
    source: "influence-blog",
    submodule_skip: true,
    influence_id: content.id,
    influence_revision: revision
  }
  if (mappedLead) {
    frontmatter.cover = mappedLead.fileName
    frontmatter.cover_alt = leadMedia?.alt_text.trim() ?? ""
  }
  if (blog.sources.length > 0) {
    frontmatter.sources = blog.sources.map((source) => ({
      title: source.title,
      ...(source.url ? { url: source.url } : {}),
      ...(source.note ? { note: source.note } : {})
    }))
  }
  if (config.frontmatterLayout) frontmatter.layout = config.frontmatterLayout
  for (const [key, value] of Object.entries(targetMetadata)) {
    if (["title", "permalink", "source_id", "source", "influence_id", "influence_revision", "submodule_skip"].includes(key)) continue
    frontmatter[key] = value
  }
  return frontmatter
}

function buildFrontmatter(input: {
  blog: NonNullable<ContentPackage["blog"]>
  content: ContentPackage
  config: BlogConfig
  author: string
  revision: string
  date: string
  permalink: string
  assetPaths: string[]
  mediaMappings: Map<string, { repoPath: string; urlPath: string; fileName: string }>
}): Record<string, unknown> {
  const { blog, content, config, author, revision, date, permalink, mediaMappings } = input
  const targetMetadata = blog.site_metadata ?? {}
  const leadMedia = blog.media.find((item) => item.role === "lead") ?? blog.media[0]
  const frontmatter: Record<string, unknown> = {
    title: blog.title.trim(),
    description: blog.excerpt.trim() || content.editorial_core.main_message.trim(),
    date,
    author,
    slug: blog.slug.trim(),
    permalink,
    influence_id: content.id,
    influence_revision: revision
  }
  if (blog.last_modified_date) frontmatter.updated = blog.last_modified_date
  if (blog.categories.length > 0) frontmatter.categories = blog.categories
  if (blog.tags.length > 0) frontmatter.tags = blog.tags
  if (blog.language) frontmatter.lang = blog.language
  if (leadMedia) {
    const mapped = mediaMappings.get(leadMedia.path.replaceAll("\\", "/").trim())
    if (mapped) frontmatter.image = mapped.urlPath
  }
  if (blog.media.length > 0) {
    frontmatter.media = blog.media.map((media) => ({
      src: mediaMappings.get(media.path.replaceAll("\\", "/").trim())?.urlPath ?? media.path,
      alt: media.alt_text,
      ...(media.credit ? { credit: media.credit } : {}),
      ...(media.caption ? { caption: media.caption } : {})
    }))
  }
  if (blog.sources.length > 0) {
    frontmatter.sources = blog.sources.map((source) => ({
      title: source.title,
      url: source.url,
      ...(source.note ? { note: source.note } : {})
    }))
  }
  if (blog.seo) {
    const seo: Record<string, unknown> = {}
    if (blog.seo.meta_title) seo.meta_title = blog.seo.meta_title
    if (blog.seo.meta_description) seo.meta_description = blog.seo.meta_description
    if (blog.seo.canonical_url) seo.canonical_url = blog.seo.canonical_url
    if (blog.seo.no_index !== undefined) seo.no_index = blog.seo.no_index
    if (blog.seo.og_image) seo.og_image = blog.seo.og_image
    if (Object.keys(seo).length > 0) frontmatter.seo = seo
  }
  const layout = typeof targetMetadata.layout === "string"
    ? targetMetadata.layout
    : config.frontmatterLayout
  if (layout) frontmatter.layout = layout
  for (const [key, value] of Object.entries(targetMetadata)) {
    if (key === "layout") continue
    if (["title", "permalink", "influence_id", "influence_revision"].includes(key)) continue
    frontmatter[key] = value
  }
  return frontmatter
}

function serializeFrontmatter(frontmatter: Record<string, unknown>): string {
  const lines = ["---"]
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined) continue
    serializeYamlEntry(key, value, lines, 0)
  }
  lines.push("---")
  return lines.join("\n")
}

function serializeYamlEntry(
  key: string,
  value: unknown,
  lines: string[],
  indent: number
): void {
  const prefix = "  ".repeat(indent)
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${prefix}${key}: []`)
      return
    }
    lines.push(`${prefix}${key}:`)
    for (const item of value) {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const entries = Object.entries(item as Record<string, unknown>)
        entries.forEach(([entryKey, entryValue], index) => {
          const entryPrefix = `${"  ".repeat(indent + 1)}${index === 0 ? "- " : "  "}${entryKey}: `
          if (entryValue !== null && typeof entryValue === "object") {
            lines.push(`${entryPrefix.trimEnd()}`)
            serializeYamlEntry(entryKey, entryValue, lines, indent + 2)
          } else {
            lines.push(`${entryPrefix}${serializeYamlScalar(entryValue)}`)
          }
        })
      } else {
        lines.push(`${"  ".repeat(indent + 1)}- ${serializeYamlScalar(item)}`)
      }
    }
    return
  }
  if (value !== null && typeof value === "object") {
    lines.push(`${prefix}${key}:`)
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      serializeYamlEntry(entryKey, entryValue, lines, indent + 1)
    }
    return
  }
  lines.push(`${prefix}${key}: ${serializeYamlScalar(value)}`)
}

function serializeYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null"
  if (typeof value === "boolean") return value ? "true" : "false"
  return JSON.stringify(String(value))
}

function parseDateParts(date: string): { year: string; month: string; day: string } {
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) throw new BlogMappingError(`Invalid article date "${date}".`)
  return { year: match[1]!, month: match[2]!, day: match[3]! }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function contentRevisionForBlog(content: ContentPackage): string {
  return computeContentRevision(content)
}

export function deterministicFileDigest(files: BlogTargetFile[]): string {
  const hash = createHash("sha256")
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update(file.path).update("\0").update(file.content)
  }
  return hash.digest("hex")
}

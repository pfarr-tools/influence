import { isAbsolute } from "node:path"

export interface BlogConfig {
  enabled: true
  baseUrl: string
  gitRemote: string
  gitBranch: string
  contentDir: string
  assetsDir: string
  assetsUrlTemplate: string
  profile: string
  postPathTemplate: string
  urlTemplate: string
  credentialRef?: string
  triggerMode: "git-webhook" | "git-webhook+webhook"
  buildWebhookUrl?: string
  buildWebhookSecret?: string
  buildStatusUrl?: string
  buildStatusSecret?: string
  worktreeRoot?: string
  authorName: string
  authorEmail: string
  defaultAuthor?: string
  frontmatterLayout?: string
  verifyMode: "auto" | "manual" | "status" | "live"
  verifyTimeoutSeconds: number
  deployMarkerTemplate?: string
  pushRetries: number
  mappingPath?: string
}

export class BlogConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BlogConfigError"
  }
}

/** Loads and validates the optional Git-backed static-site blog adapter configuration. */
export function loadBlogConfig(
  environment: Record<string, string | undefined> = process.env
): BlogConfig | null {
  const enabled = parseBoolean(environment.BLOG_ENABLED, false)
  if (!enabled) return null

  const baseUrl = required(environment.BLOG_BASE_URL, "BLOG_BASE_URL")
  let parsedBaseUrl: URL
  try {
    parsedBaseUrl = new URL(baseUrl)
  } catch {
    throw new BlogConfigError("BLOG_BASE_URL must be a valid absolute URL.")
  }
  if (parsedBaseUrl.protocol !== "https:" && parsedBaseUrl.protocol !== "http:") {
    throw new BlogConfigError("BLOG_BASE_URL must use http or https.")
  }
  if (parsedBaseUrl.username || parsedBaseUrl.password) {
    throw new BlogConfigError("BLOG_BASE_URL must not contain credentials.")
  }

  const gitRemote = required(environment.BLOG_GIT_REMOTE, "BLOG_GIT_REMOTE")
  if (gitRemote.startsWith("-") || /[\r\n]/.test(gitRemote)) {
    throw new BlogConfigError("BLOG_GIT_REMOTE must not start with '-' or contain newlines.")
  }
  const gitBranch = required(environment.BLOG_GIT_BRANCH, "BLOG_GIT_BRANCH")
  if (
    gitBranch.startsWith("-") ||
    gitBranch.includes("..") ||
    !/^[A-Za-z0-9._/-]+$/.test(gitBranch)
  ) {
    throw new BlogConfigError("BLOG_GIT_BRANCH contains unsupported characters.")
  }
  const profile = (environment.BLOG_PROFILE?.trim() || "eleventy").toLowerCase()
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(profile)) {
    throw new BlogConfigError("BLOG_PROFILE contains unsupported characters.")
  }
  const contentDir = normalizeRelativeDir(required(environment.BLOG_CONTENT_DIR, "BLOG_CONTENT_DIR"), "BLOG_CONTENT_DIR")
  const assetsDir = normalizeRelativeDir(required(environment.BLOG_ASSETS_DIR, "BLOG_ASSETS_DIR"), "BLOG_ASSETS_DIR")

  const postPathTemplate = environment.BLOG_POST_PATH_TEMPLATE?.trim() ||
    (profile === "eleventy" ? "{{slug}}/index.md" : "{{year}}/{{slug}}.md")
  const urlTemplate = environment.BLOG_URL_TEMPLATE?.trim() ||
    (profile === "eleventy" ? "{{baseUrl}}/blog/{{slug}}/" : "{{baseUrl}}/{{slug}}/")
  validateTemplate(postPathTemplate, "BLOG_POST_PATH_TEMPLATE")
  validateTemplate(urlTemplate, "BLOG_URL_TEMPLATE")
  if (!urlTemplate.startsWith("{{baseUrl}}")) {
    throw new BlogConfigError("BLOG_URL_TEMPLATE must start with {{baseUrl}} to keep URLs on the configured site.")
  }

  const triggerModeRaw = (environment.BLOG_TRIGGER_MODE?.trim() || "git-webhook").toLowerCase()
  if (triggerModeRaw !== "git-webhook" && triggerModeRaw !== "git-webhook+webhook") {
    throw new BlogConfigError('BLOG_TRIGGER_MODE must be "git-webhook" or "git-webhook+webhook".')
  }
  const triggerMode = triggerModeRaw

  const buildWebhookUrl = optionalUrl(environment.BLOG_BUILD_WEBHOOK_URL, "BLOG_BUILD_WEBHOOK_URL")
  if (triggerMode === "git-webhook+webhook" && !buildWebhookUrl) {
    throw new BlogConfigError("BLOG_BUILD_WEBHOOK_URL is required for BLOG_TRIGGER_MODE=git-webhook+webhook.")
  }
  const buildStatusUrl = optionalUrl(environment.BLOG_BUILD_STATUS_URL, "BLOG_BUILD_STATUS_URL")

  const verifyModeRaw = (environment.BLOG_VERIFY_MODE?.trim().toLowerCase() || "auto") as BlogConfig["verifyMode"]
  if (!["auto", "manual", "status", "live"].includes(verifyModeRaw)) {
    throw new BlogConfigError('BLOG_VERIFY_MODE must be one of "auto", "manual", "status" or "live".')
  }
  const deployMarkerTemplate = environment.BLOG_DEPLOY_MARKER_TEMPLATE?.trim() || undefined
  validateTemplate(postPathTemplate, "BLOG_POST_PATH_TEMPLATE", ALLOWED_PATH_TOKENS)
  validateTemplate(urlTemplate, "BLOG_URL_TEMPLATE", ALLOWED_URL_TOKENS)
  if (deployMarkerTemplate) validateTemplate(deployMarkerTemplate, "BLOG_DEPLOY_MARKER_TEMPLATE", ALLOWED_MARKER_TOKENS)

  const assetsUrlTemplateRaw = environment.BLOG_ASSET_URL_TEMPLATE?.trim()
  const assetsUrlTemplate = assetsUrlTemplateRaw ||
    (profile === "eleventy" ? "{{fileName}}" : `/${assetsDir}/{{relativePath}}`)
  validateTemplate(assetsUrlTemplate, "BLOG_ASSET_URL_TEMPLATE", ALLOWED_ASSET_URL_TOKENS)
  if (
    !assetsUrlTemplate.startsWith("/") &&
    !assetsUrlTemplate.startsWith("{{baseUrl}}") &&
    !assetsUrlTemplate.startsWith("{{fileName}}")
  ) {
    throw new BlogConfigError("BLOG_ASSET_URL_TEMPLATE must start with '/', '{{baseUrl}}' or '{{fileName}}'.")
  }

  const worktreeRoot = environment.BLOG_WORKTREE_ROOT?.trim() || undefined
  const mappingPath = environment.BLOG_MAPPING_PATH?.trim() || undefined
  const authorName = environment.BLOG_AUTHOR_NAME?.trim() || environment.GIT_USER_NAME?.trim() || "Influence"
  const authorEmail = environment.BLOG_AUTHOR_EMAIL?.trim() || environment.GIT_USER_EMAIL?.trim() || "influence@localhost.invalid"
  if (!/^[^\r\n<>]+@[^\r\n<>]+$/.test(authorEmail)) {
    throw new BlogConfigError("BLOG_AUTHOR_EMAIL must be a valid email address.")
  }
  if (/[\r\n<>]/.test(authorName)) {
    throw new BlogConfigError("BLOG_AUTHOR_NAME must not contain control characters or angle brackets.")
  }

  return {
    enabled: true,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    gitRemote,
    gitBranch,
    contentDir,
    assetsDir,
    assetsUrlTemplate,
    profile,
    postPathTemplate,
    urlTemplate,
    credentialRef: environment.BLOG_GIT_CREDENTIAL_REF?.trim() || undefined,
    triggerMode,
    buildWebhookUrl,
    buildWebhookSecret: environment.BLOG_BUILD_WEBHOOK_SECRET?.trim() || undefined,
    buildStatusUrl,
    buildStatusSecret: environment.BLOG_BUILD_STATUS_SECRET?.trim() || undefined,
    worktreeRoot,
    authorName,
    authorEmail,
    defaultAuthor: environment.BLOG_DEFAULT_AUTHOR?.trim() || undefined,
    frontmatterLayout: environment.BLOG_FRONTMATTER_LAYOUT?.trim() || undefined,
    verifyMode: verifyModeRaw,
    verifyTimeoutSeconds: positiveInt(environment.BLOG_VERIFY_TIMEOUT_SECONDS, 300, "BLOG_VERIFY_TIMEOUT_SECONDS"),
    deployMarkerTemplate,
    pushRetries: positiveInt(environment.BLOG_PUSH_RETRIES, 3, "BLOG_PUSH_RETRIES"),
    mappingPath
  }
}

export type BlogProfile = BlogConfig["profile"]

const ALLOWED_PATH_TOKENS = new Set(["slug", "id", "year", "month", "day", "title"])
const ALLOWED_URL_TOKENS = new Set(["baseUrl", "slug", "id", "year", "month", "day"])
const ALLOWED_ASSET_URL_TOKENS = new Set(["baseUrl", "relativePath", "repoPath", "assetsDir", "slug", "fileName"])
const ALLOWED_MARKER_TOKENS = new Set(["articleId", "revision", "commitSha", "slug", "permalink"])

function required(value: string | undefined, name: string): string {
  const trimmed = value?.trim()
  if (!trimmed) throw new BlogConfigError(`${name} is required when BLOG_ENABLED=true.`)
  return trimmed
}

function normalizeRelativeDir(value: string, name: string): string {
  const normalized = value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")
  if (
    normalized.length === 0 ||
    normalized.includes("..") ||
    isAbsolute(normalized) ||
    normalized.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    throw new BlogConfigError(`${name} must be a clean relative repository path.`)
  }
  return normalized
}

function optionalUrl(value: string | undefined, name: string): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new BlogConfigError(`${name} must be a valid absolute URL.`)
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new BlogConfigError(`${name} must use http or https.`)
  }
  return trimmed
}

function validateTemplate(template: string, name: string, allowed?: Set<string>): void {
  // eslint-disable-next-line no-control-regex
  if (!template || template.length > 300 || /[\r\n\u0000]/.test(template)) {
    throw new BlogConfigError(`${name} is not a valid template.`)
  }
  for (const match of template.matchAll(/\{\{([^}]+)\}\}/g)) {
    const token = match[1]?.trim() ?? ""
    if (allowed && !allowed.has(token)) {
      throw new BlogConfigError(`${name} contains unsupported placeholder "{{${token}}}".`)
    }
  }
  if (template.replace(/\{\{[^}]+\}\}/g, "").includes("{{")) {
    throw new BlogConfigError(`${name} contains an unclosed placeholder.`)
  }
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (!value?.trim()) return fallback
  const parsed = Number(value.trim())
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 86400) {
    throw new BlogConfigError(`${name} must be a positive integer.`)
  }
  return parsed
}

import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { withFileLock } from "../storage/file-lock.js"
import type { BlogConfig } from "./blog-config.js"
import type { BlogArticleMapping, BlogTargetFile } from "./blog-mapping.js"
import { assertSafeRepoPath } from "./blog-mapping.js"

const execFileAsync = promisify(execFile)

export class BlogGitError extends Error {
  readonly code: string
  constructor(message: string, code = "BLOG_GIT_ERROR") {
    super(message)
    this.name = "BlogGitError"
    this.code = code
  }
}

export class BlogCollisionError extends BlogGitError {
  constructor(message: string) {
    super(message, "BLOG_COLLISION")
    this.name = "BlogCollisionError"
  }
}

export interface BlogGitPublishResult {
  commitSha: string
  articlePath: string
  permalink: string
  assetPaths: string[]
  existingCommit: boolean
  pushedAt: string
  buildTrigger?: {
    attempted: boolean
    triggered: boolean
    error?: string
  }
}

export interface BlogMappingRecord {
  articleId: string
  articlePath: string
  permalink: string
  commitSha: string
  revision: string
  updatedAt: string
}

export interface BlogDeploymentRecord {
  articleId: string
  revision: string
  commitSha: string
  permalink: string
  checkedAt: string
  status: "deployed" | "pending" | "failed"
  detail?: string
  buildStatus?: string
  liveUrl?: string
  timedOut?: boolean
}

/** Runtime state outside the content and deployment trees. */
export class BlogStateStore {
  private readonly storePath: string

  constructor(private readonly stateDir: string, configuredPath?: string) {
    this.storePath = configuredPath || join(stateDir, "blog-state.json")
  }

  async getMapping(articleId: string): Promise<BlogMappingRecord | undefined> {
    const state = await this.read()
    return state.mappings[articleId]
  }

  async saveMapping(record: BlogMappingRecord): Promise<void> {
    await withFileLock(this.storePath, async () => {
      const state = await this.read()
      state.mappings[record.articleId] = record
      await this.write(state)
    })
  }

  async wasCommitTriggered(commitSha: string): Promise<boolean> {
    const state = await this.read()
    return Boolean(state.triggeredCommits[commitSha])
  }

  async markCommitTriggered(commitSha: string, articleId: string): Promise<void> {
    await withFileLock(this.storePath, async () => {
      const state = await this.read()
      state.triggeredCommits[commitSha] = { at: new Date().toISOString(), articleId }
      const keys = Object.keys(state.triggeredCommits)
      if (keys.length > 500) {
        for (const key of keys.slice(0, keys.length - 500)) delete state.triggeredCommits[key]
      }
      await this.write(state)
    })
  }

  private async read(): Promise<{ mappings: Record<string, BlogMappingRecord>; triggeredCommits: Record<string, { at: string; articleId: string }> }> {
    try {
      const parsed = JSON.parse(await readFile(this.storePath, "utf8")) as Partial<{ mappings: Record<string, BlogMappingRecord>; triggeredCommits: Record<string, { at: string; articleId: string }> }>
      return { mappings: parsed.mappings ?? {}, triggeredCommits: parsed.triggeredCommits ?? {} }
    } catch {
      return { mappings: {}, triggeredCommits: {} }
    }
  }

  private async write(state: unknown): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true, mode: 0o700 })
    const temp = `${this.storePath}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    const { rename } = await import("node:fs/promises")
    await rename(temp, this.storePath)
  }
}

export class BlogGitPublisher {
  private readonly state: BlogStateStore

  constructor(
    private readonly config: BlogConfig,
    private readonly stateDir: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    this.state = new BlogStateStore(stateDir, config.mappingPath)
  }

  async getMapping(articleId: string): Promise<BlogMappingRecord | undefined> {
    return this.state.getMapping(articleId)
  }

  async publish(mapping: BlogArticleMapping): Promise<BlogGitPublishResult> {
    if (!this.config || !this.config.enabled) throw new BlogGitError("Blog adapter is disabled.")
    for (const file of mapping.files) assertSafeRepoPath(file.path)
    const worktreeParent = resolve(this.config.worktreeRoot || join(this.stateDir, "blog-worktrees"))
    await mkdir(worktreeParent, { recursive: true, mode: 0o700 })
    let lastError: unknown
    const attempts = Math.max(1, this.config.pushRetries)

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const worktree = await mkdtemp(join(worktreeParent, "publish-"))
      try {
        await this.prepareCheckout(worktree)
        const existingCommit = await findExistingCommitForRevision(worktree, mapping.articleId, mapping.revision)
        if (existingCommit) {
          const articlePath = await findArticlePathInCommit(worktree, existingCommit, mapping.articlePath)
          const result: BlogGitPublishResult = {
            commitSha: existingCommit,
            articlePath,
            permalink: mapping.permalink,
            assetPaths: mapping.assetPaths,
            existingCommit: true,
            pushedAt: new Date().toISOString()
          }
          await this.recordMapping(mapping, result)
          result.buildTrigger = await this.maybeTriggerBuild(mapping.articleId, result.commitSha)
          return result
        }

        await this.assertNoUnexpectedCollisions(worktree, mapping)
        await writeTargetFiles(worktree, mapping.files)
        await this.commitFiles(worktree, mapping)
        const commitSha = await revParse(worktree, "HEAD")
        await this.push(worktree)
        const result: BlogGitPublishResult = {
          commitSha,
          articlePath: mapping.articlePath,
          permalink: mapping.permalink,
          assetPaths: mapping.assetPaths,
          existingCommit: false,
          pushedAt: new Date().toISOString()
        }
        await this.recordMapping(mapping, result)
        result.buildTrigger = await this.maybeTriggerBuild(mapping.articleId, commitSha)
        return result
      } catch (error) {
        lastError = error
        if (error instanceof BlogCollisionError) throw error
        if (!isRetryablePushError(error) || attempt >= attempts) break
      } finally {
        await rm(worktree, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    throw lastError instanceof Error
      ? lastError instanceof BlogGitError
        ? lastError
        : new BlogGitError(sanitizeGitError(lastError.message), "BLOG_PUSH_FAILED")
      : new BlogGitError("Git publication failed.")
  }

  async triggerExistingBuild(articleId: string, commitSha: string): Promise<{ attempted: boolean; triggered: boolean; error?: string }> {
    return (await this.maybeTriggerBuild(articleId, commitSha, true)) ?? { attempted: false, triggered: false, error: "Build webhook is not configured." }
  }

  async verifyDeployment(input: {
    articleId: string
    revision: string
    commitSha: string
    permalink: string
    pushedAt?: string
  }): Promise<BlogDeploymentRecord> {
    const mode = resolveVerifyMode(this.config)
    if (mode === "manual") {
      return {
        articleId: input.articleId,
        revision: input.revision,
        commitSha: input.commitSha,
        permalink: input.permalink,
        checkedAt: new Date().toISOString(),
        status: "pending",
        detail: "Deployment verification is manual; confirm live publication explicitly."
      }
    }
    if (mode === "status") {
      return this.verifyViaStatus(input)
    }
    if (mode === "live") {
      return this.verifyViaLivePage(input)
    }
    return {
      articleId: input.articleId,
      revision: input.revision,
      commitSha: input.commitSha,
      permalink: input.permalink,
      checkedAt: new Date().toISOString(),
      status: "pending",
      detail: "No deployment status URL or live verification marker is configured."
    }
  }

  private async verifyViaStatus(input: {
    articleId: string
    revision: string
    commitSha: string
    permalink: string
    pushedAt?: string
  }): Promise<BlogDeploymentRecord> {
    const template = this.config.buildStatusUrl
    if (!template) {
      return pendingRecord(input, "BLOG_BUILD_STATUS_URL is not configured.")
    }
    const url = template
      .replaceAll("{{commitSha}}", encodeURIComponent(input.commitSha))
      .replaceAll("{{branch}}", encodeURIComponent(this.config.gitBranch))
      .replaceAll("{{articleId}}", encodeURIComponent(input.articleId))
    try {
      const response = await fetchWithTimeout(this.fetchImpl, url, {
        headers: this.config.buildStatusSecret
          ? { authorization: `Bearer ${this.config.buildStatusSecret}` }
          : {}
      }, 10_000)
      if (!response.ok) {
        return pendingRecord(input, `Build status endpoint returned HTTP ${response.status}.`, undefined, true)
      }
      const payload = await response.json() as Record<string, unknown>
      const remoteSha = firstString(payload, ["commitSha", "commit", "sha", "head"])
      if (remoteSha && !input.commitSha.startsWith(remoteSha) && !remoteSha.startsWith(input.commitSha)) {
        return pendingRecord(input, "Build status describes a different commit.", undefined, true)
      }
      const statusText = (firstString(payload, ["status", "state", "conclusion", "result"]) ?? "").toLowerCase()
      if (["success", "succeeded", "deployed", "ready", "complete", "completed", "passed", "pass"].includes(statusText)) {
        const liveUrl = firstString(payload, ["url", "permalink", "liveUrl"]) ?? input.permalink
        return {
          articleId: input.articleId,
          revision: input.revision,
          commitSha: input.commitSha,
          permalink: input.permalink,
          checkedAt: new Date().toISOString(),
          status: "deployed",
          buildStatus: statusText,
          liveUrl
        }
      }
      if (["failure", "failed", "error", "cancelled", "canceled", "errored"].includes(statusText)) {
        return {
          articleId: input.articleId,
          revision: input.revision,
          commitSha: input.commitSha,
          permalink: input.permalink,
          checkedAt: new Date().toISOString(),
          status: "failed",
          detail: firstString(payload, ["message", "error", "detail"]) ?? `Build status is ${statusText}.`,
          buildStatus: statusText
        }
      }
      return pendingRecord(input, firstString(payload, ["message", "detail"]) ?? `Build status is "${statusText || "pending"}".`, statusText)
    } catch (error) {
      return pendingRecord(input, error instanceof Error ? error.message : "Build status request failed.", undefined, true)
    }
  }

  private async verifyViaLivePage(input: {
    articleId: string
    revision: string
    commitSha: string
    permalink: string
    pushedAt?: string
  }): Promise<BlogDeploymentRecord> {
    const markerTemplate = this.config.deployMarkerTemplate
    if (!markerTemplate) {
      return pendingRecord(input, "BLOG_DEPLOY_MARKER_TEMPLATE is required for live verification.")
    }
    const expectedMarker = markerTemplate
      .replaceAll("{{articleId}}", input.articleId)
      .replaceAll("{{revision}}", input.revision)
      .replaceAll("{{commitSha}}", input.commitSha)
      .replaceAll("{{slug}}", "")
      .replaceAll("{{permalink}}", input.permalink)
    try {
      const response = await fetchWithTimeout(this.fetchImpl, input.permalink, {
        headers: { accept: "text/html,application/xhtml+xml" }
      }, 10_000, 5)
      if (!response.ok) {
        return pendingRecord(input, `Live page returned HTTP ${response.status}.`, undefined, true)
      }
      const html = (await readLimitedText(response, 1_000_000)).toLowerCase()
      if (html.includes(expectedMarker.toLowerCase())) {
        return {
          articleId: input.articleId,
          revision: input.revision,
          commitSha: input.commitSha,
          permalink: input.permalink,
          checkedAt: new Date().toISOString(),
          status: "deployed",
          liveUrl: input.permalink,
          buildStatus: "live-marker-matched"
        }
      }
      return pendingRecord(input, "Live page responded but does not yet contain the approved article marker.", "pending-marker")
    } catch (error) {
      return pendingRecord(input, error instanceof Error ? error.message : "Live page verification failed.", undefined, true)
    }
  }

  private async recordMapping(mapping: BlogArticleMapping, result: BlogGitPublishResult): Promise<void> {
    await this.state.saveMapping({
      articleId: mapping.articleId,
      articlePath: result.articlePath,
      permalink: mapping.permalink,
      commitSha: result.commitSha,
      revision: mapping.revision,
      updatedAt: new Date().toISOString()
    })
  }

  private async maybeTriggerBuild(
    articleId: string,
    commitSha: string,
    allowRetry = false
  ): Promise<{ attempted: boolean; triggered: boolean; error?: string } | undefined> {
    if (this.config.triggerMode !== "git-webhook+webhook" || !this.config.buildWebhookUrl) {
      return undefined
    }
    if (!allowRetry && await this.state.wasCommitTriggered(commitSha)) {
      return { attempted: false, triggered: true }
    }
    try {
      const response = await fetchWithTimeout(this.fetchImpl, this.config.buildWebhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.config.buildWebhookSecret
            ? { authorization: `Bearer ${this.config.buildWebhookSecret}` }
            : {})
        },
        body: JSON.stringify({
          event: "blog.publication.pushed",
          articleId,
          commitSha,
          branch: this.config.gitBranch
        })
      }, 15_000)
      if (!response.ok) {
        return { attempted: true, triggered: false, error: `Build trigger returned HTTP ${response.status}.` }
      }
      await this.state.markCommitTriggered(commitSha, articleId)
      return { attempted: true, triggered: true }
    } catch (error) {
      return { attempted: true, triggered: false, error: error instanceof Error ? error.message : "Build trigger failed." }
    }
  }

  private async prepareCheckout(worktree: string): Promise<void> {
    await git(worktree, ["init", "-q"])
    await git(worktree, ["remote", "add", "origin", this.config.gitRemote])
    try {
      await git(worktree, ["fetch", "--depth=1", "origin", this.config.gitBranch], true)
    } catch {
      await git(worktree, ["fetch", "origin", this.config.gitBranch], true)
    }
    await git(worktree, ["checkout", "-q", "-B", this.config.gitBranch, "FETCH_HEAD"])
  }

  private async assertNoUnexpectedCollisions(
    worktree: string,
    mapping: BlogArticleMapping
  ): Promise<void> {
    const articleAbsolute = resolve(worktree, mapping.articlePath)
    const existingArticle = await readFile(articleAbsolute, "utf8").catch(() => undefined)
    if (existingArticle !== undefined) {
      const existingId = parseInfluenceId(existingArticle)
      if (existingId !== mapping.articleId) {
        throw new BlogCollisionError(
          `Target article path "${mapping.articlePath}" already exists for another article.`
        )
      }
    } else {
      const existingAtOtherPath = await findArticleById(worktree, this.config.contentDir, mapping.articleId)
      if (existingAtOtherPath && existingAtOtherPath !== mapping.articlePath) {
        throw new BlogCollisionError(
          `Article "${mapping.articleId}" already exists at "${existingAtOtherPath}"; reconcile its stable mapping before publishing.`
        )
      }
      for (const assetPath of mapping.assetPaths) {
        const existingAsset = await readFile(resolve(worktree, assetPath)).catch(() => undefined)
        if (existingAsset !== undefined) {
          throw new BlogCollisionError(`Target asset path "${assetPath}" already exists.`)
        }
      }
    }
    // Reject symlinks or path escape attempts in the checkout.
    const stat = await import("node:fs/promises").then(({ realpath }) => realpath(worktree))
    for (const file of mapping.files) {
      const full = resolve(stat, file.path)
      if (!full.startsWith(`${stat}/`)) {
        throw new BlogCollisionError(`Target path escapes the isolated checkout: ${file.path}`)
      }
    }
  }

  private async commitFiles(worktree: string, mapping: BlogArticleMapping): Promise<void> {
    const paths = mapping.files.map((file) => file.path)
    await git(worktree, ["add", "--", ...paths])
    const message = [
      `Publish blog article ${mapping.articleId} (${mapping.slug})`,
      "",
      `Influence-Article-ID: ${mapping.articleId}`,
      `Influence-Revision: ${mapping.revision}`
    ].join("\n")
    await git(worktree, [
      "-c", `user.name=${this.config.authorName}`,
      "-c", `user.email=${this.config.authorEmail}`,
      "commit", "-q", "-m", message
    ])
  }

  private async push(worktree: string): Promise<void> {
    const args = [...this.credentialArgs(), "push", "origin", `HEAD:refs/heads/${this.config.gitBranch}`]
    await git(worktree, args)
  }

  private credentialArgs(): string[] {
    if (!this.config.credentialRef) return []
    return ["-c", `credential.helper=${this.config.credentialRef}`]
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM ?? process.env.GIT_CONFIG_NOSYSTEM
  }
}

async function git(cwd: string, args: string[], includeStderr = false): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync("git", ["-C", cwd, ...args], {
      cwd,
      env: gitEnv(),
      maxBuffer: 20 * 1024 * 1024
    })
    return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
  } catch (error) {
    const candidate = error as { stderr?: string; stdout?: string; message?: string }
    const detail = includeStderr
      ? sanitizeGitError(`${candidate.stderr ?? ""} ${candidate.stdout ?? ""}`)
      : sanitizeGitError(candidate.stderr || candidate.message || "git command failed")
    const wrapped = new BlogGitError(detail, "BLOG_GIT_COMMAND_FAILED") as BlogGitError & { gitOutput?: string }
    wrapped.gitOutput = `${candidate.stderr ?? ""}\n${candidate.stdout ?? ""}`
    throw wrapped
  }
}

async function revParse(cwd: string, ref: string): Promise<string> {
  const { stdout } = await git(cwd, ["rev-parse", ref])
  return stdout.trim()
}

async function findExistingCommitForRevision(
  cwd: string,
  articleId: string,
  revision: string
): Promise<string | undefined> {
  const { stdout } = await git(cwd, ["log", "--format=%H%x1f%B%x1e", "FETCH_HEAD"])
  for (const record of stdout.split("\x1e")) {
    const [sha, message] = record.trim().split("\x1f")
    if (!sha || !message) continue
    const id = extractTrailer(message, "Influence-Article-ID")
    const rev = extractTrailer(message, "Influence-Revision")
    if (id === articleId && rev === revision) return sha.trim()
  }
  return undefined
}

async function findArticlePathInCommit(cwd: string, commitSha: string, fallback: string): Promise<string> {
  try {
    const { stdout } = await git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", commitSha])
    const markdown = stdout.split("\n").map((line) => line.trim()).find((line) => /\.(md|mdx|markdown)$/i.test(line))
    return markdown || fallback
  } catch {
    return fallback
  }
}

async function writeTargetFiles(worktree: string, files: BlogTargetFile[]): Promise<void> {
  const root = await import("node:fs/promises").then(({ realpath }) => realpath(worktree))
  for (const file of files) {
    const target = resolve(root, assertSafeRepoPath(file.path))
    if (!target.startsWith(`${root}/`)) {
      throw new BlogCollisionError(`Target path escapes checkout: ${file.path}`)
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.content)
  }
}

function parseInfluenceId(markdown: string): string | undefined {
  const match = markdown.match(/^influence_id:\s*"?([^"\n]+)"?\s*$/m)
  return match?.[1]?.trim()
}

async function findArticleById(
  worktree: string,
  contentDir: string,
  articleId: string
): Promise<string | undefined> {
  const targetDir = resolve(worktree, contentDir)
  const { readdir, stat } = await import("node:fs/promises")
  async function walk(directory: string): Promise<string | undefined> {
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch { return undefined }
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        const found = await walk(full)
        if (found) return found
      } else if (entry.isFile() && /\.(md|mdx|markdown)$/i.test(entry.name)) {
        const content = await readFile(full, "utf8")
        if (parseInfluenceId(content) === articleId) {
          const info = await stat(full)
          return full.slice(worktree.length + 1) || entry.name
        }
      }
    }
    return undefined
  }
  return walk(targetDir)
}

function extractTrailer(message: string, key: string): string | undefined {
  const match = message.match(new RegExp(`^${key}:\\s*(.+)$`, "mi"))
  return match?.[1]?.trim()
}

function isRetryablePushError(error: unknown): boolean {
  const output = (error as { gitOutput?: string; message?: string }).gitOutput ?? (error instanceof Error ? error.message : "")
  return /non-fast-forward|fetch first|rejected|failed to push some refs|stale info/i.test(output)
}

function sanitizeGitError(value: string): string {
  return value
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, "https://***:***@")
    .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, "$1***")
    .replace(/(token|password|secret)=([^\s&]+)/gi, "$1=***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500)
}

function resolveVerifyMode(config: BlogConfig): "manual" | "status" | "live" {
  if (config.verifyMode === "manual") return "manual"
  if (config.verifyMode === "status") return "status"
  if (config.verifyMode === "live") return "live"
  if (config.buildStatusUrl) return "status"
  if (config.deployMarkerTemplate) return "live"
  return "manual"
}

function pendingRecord(
  input: { articleId: string; revision: string; commitSha: string; permalink: string },
  detail: string,
  buildStatus?: string,
  timedOut = false
): BlogDeploymentRecord {
  return {
    articleId: input.articleId,
    revision: input.revision,
    commitSha: input.commitSha,
    permalink: input.permalink,
    checkedAt: new Date().toISOString(),
    status: "pending",
    detail,
    buildStatus,
    timedOut
  }
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim().length > 0) return value.trim()
  }
  return undefined
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs: number,
  maxRedirects = 0
): Promise<Response> {
  let currentUrl = url
  for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
    const response = await fetchImpl(currentUrl, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location")
      if (!location || redirect === maxRedirects) return response
      const next = new URL(location, currentUrl)
      if (next.protocol !== "https:" && next.protocol !== "http:") {
        throw new Error("Unsafe redirect target protocol.")
      }
      if (next.origin !== new URL(currentUrl).origin) {
        throw new Error("Cross-origin redirect rejected during deployment verification.")
      }
      currentUrl = next.toString()
      continue
    }
    return response
  }
  throw new Error("Too many redirects.")
}

async function readLimitedText(response: Response, limit: number): Promise<string> {
  const text = await response.text()
  return text.slice(0, limit)
}

export function blogArticleContentDigest(files: BlogTargetFile[]): string {
  const hash = createHash("sha256")
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update(file.path).update("\0").update(file.content)
  }
  return hash.digest("hex")
}

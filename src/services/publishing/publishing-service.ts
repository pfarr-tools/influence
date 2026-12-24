import type { Calendar, CalendarPost } from "../../domain/calendar.js"
import { randomUUID } from "node:crypto"
import { relative, resolve } from "node:path"
import sharp from "sharp"
import { getPostById } from "../calendar/calendar-service.js"
import {
  assertContentApproved,
  getContentOutputPaths,
  isPublicationApproved,
  pathExists,
  readContentPackage,
  readJsonFile
} from "../content/content-storage.js"
import { computeContentFingerprint } from "../content/revision.js"
import { PublicationJobStore } from "./job-store.js"
import type {
  DeploymentVerification,
  PublicationAdapter,
  PublicationDeploymentState,
  PublicationJob,
  PublicationPlatform
} from "./types.js"
import { containsUrl, limitSocialText } from "./text-utils.js"

export interface PublishingServiceOptions {
  deploymentVerifyTimeoutMs?: number
}

class NonRetryablePublicationError extends Error {}

/** Creates or schedules approved jobs and executes them idempotently. */
export class PublishingService {
  constructor(
    private readonly outputRoot: string,
    private readonly adapters: Map<PublicationPlatform, PublicationAdapter>,
    private readonly store = new PublicationJobStore(outputRoot),
    private readonly options: PublishingServiceOptions = {}
  ) {}

  async schedulePost(
    calendar: Calendar,
    postId: string,
    platform: PublicationPlatform,
    at: string | null,
    format = "default",
    timezone = "Europe/Berlin",
    options: { force?: boolean; allowUpdate?: boolean; dependsOnBlogDeployment?: boolean } = {}
  ): Promise<PublicationJob> {
    const post = getPostById(calendar, postId)
    const contentPaths = getContentOutputPaths(this.outputRoot, post)
    const content = await readContentPackage(contentPaths.contentPath)
    if (!options.force) assertContentApproved(content, contentPaths.contentPath)
    const fingerprint = await computeContentFingerprint(content, contentPaths.baseDir)
    if (
      !(await isPublicationApproved(contentPaths.publicationApprovalPath, { ...fingerprint, platform })) &&
      !options.force
    ) {
      throw new Error("Die Veröffentlichung ist für diesen Beitrag noch nicht ausdrücklich freigegeben.")
    }
    if (platform === "blog" && !content.blog && !options.force) {
      throw new Error("Für eine Blog-Veröffentlichung fehlt der Blog-Artikel im Content-Paket.")
    }
    const existing = (await this.store.list()).find(
      (job) =>
        job.postId === postId &&
        job.platform === platform &&
        job.format === format &&
        !["failed", "build_failed"].includes(job.status)
    )
    if (existing) return existing

    // For blog updates, require explicit acknowledgement of an existing published article.
    if (platform === "blog" && !options.allowUpdate) {
      const archived = await this.store.listArchived(postId, post.datum)
      const prior = archived.find((job) => job.platform === "blog" && job.status === "published")
      if (prior && prior.contentRevision && prior.contentRevision !== fingerprint.contentRevision) {
        throw new Error(
          "Dieser Blog-Beitrag wurde bereits veröffentlicht. Eine erneute Veröffentlichung ist ein ausdrücklich freizugebendes Update (allowUpdate)."
        )
      }
    }

    const text = limitTextForPlatform(getPlatformText(content, platform), platform)
    const assets = await resolvePublicationAssetsForJob(
      this.outputRoot,
      post,
      platform,
      format,
      content
    )
    return this.store.create({
      postId,
      contentDate: post.datum,
      platform,
      format,
      scheduledAt: at,
      timezone,
      status: at ? "scheduled" : "approved",
      text,
      assets,
      altTexts: [content.visual.alt_text],
      contentRevision: fingerprint.contentRevision,
      ...(options.dependsOnBlogDeployment ? { dependsOnBlogDeployment: true } : {})
    })
  }

  async runDue(now = new Date(), onProgress?: PublicationProgressHandler): Promise<PublicationJob[]> {
    const jobs = await this.store.list()
    const dueJobs = jobs.filter(
      (job) =>
        job.status === "approved" ||
        job.status === "build_pending" ||
        (job.status === "scheduled" && job.scheduledAt && new Date(job.scheduledAt).getTime() <= now.getTime())
    ).sort((left, right) => (left.platform === "blog" ? -1 : 0) - (right.platform === "blog" ? -1 : 0))
    onProgress?.({ type: "scan-complete", due: dueJobs.length, total: jobs.length })
    const results: PublicationJob[] = []
    for (const job of dueJobs) {
      onProgress?.({ type: "started", job })
      const latest = await this.store.get(job.id)
      if (!latest) continue
      const result = await this.runJob(latest)
      results.push(result)
      onProgress?.({ type: "finished", job: result })
    }
    return results
  }

  /** Polls deployment state for pushed blog jobs without creating commits. */
  async reconcileDeployments(now = new Date()): Promise<PublicationJob[]> {
    const jobs = await this.store.list()
    const pending = jobs.filter(
      (job) =>
        job.status === "build_pending" ||
        (job.status === "build_failed" && Boolean(job.commitSha))
    )
    const results: PublicationJob[] = []
    for (const job of pending) {
      results.push(await this.runDeploymentStage(job, false, now))
    }
    return results
  }

  async retry(jobId: string): Promise<PublicationJob> {
    const job = await this.store.get(jobId)
    if (!job) throw new Error(`Publication Job "${jobId}" nicht gefunden.`)
    if (job.status === "build_pending" || job.status === "build_failed" || (job.status === "failed" && job.commitSha)) {
      return this.runDeploymentStage(job, true)
    }
    if (job.status !== "failed") throw new Error("Nur fehlgeschlagene Jobs können erneut versucht werden.")
    return this.runJob(job)
  }

  /** Cancels a scheduled publication before the scheduler can execute it. */
  async cancelScheduled(
    postId: string,
    platform: PublicationPlatform,
    format = "default"
  ): Promise<PublicationJob> {
    const job = (await this.store.list()).find(
      (item) =>
        item.postId === postId &&
        item.platform === platform &&
        item.format === format &&
        item.status === "scheduled"
    )
    if (!job) throw new Error(`Keine geplante Veröffentlichung für ${platform} gefunden.`)
    await this.store.remove(job.id)
    return job
  }

  /** Publishes an existing approved or scheduled job immediately. */
  async publishNow(postId: string, platform: PublicationPlatform): Promise<PublicationJob> {
    const job = (await this.store.list()).find(
      (item) => item.postId === postId && item.platform === platform
    )
    if (!job) throw new Error(`Kein Publication Job für ${platform} gefunden.`)
    if (job.status === "build_pending") {
      return this.runDeploymentStage(job, false)
    }
    if (job.status === "build_failed") {
      return this.runDeploymentStage(job, true)
    }
    if (!["approved", "scheduled", "failed"].includes(job.status)) {
      throw new Error(`Job kann im Status „${job.status}“ nicht sofort ausgeführt werden.`)
    }
    return this.runJob({ ...job, scheduledAt: new Date().toISOString() })
  }

  /** Explicitly confirms deployment after manual verification, recording the reason. */
  async markPublishedManually(
    jobId: string,
    reason: string,
    now = new Date()
  ): Promise<PublicationJob> {
    const job = await this.store.get(jobId)
    if (!job) throw new Error(`Publication Job "${jobId}" nicht gefunden.`)
    if (!reason.trim()) throw new Error("A reason is required to confirm publication manually.")
    if (!["build_pending", "build_failed", "processing", "failed"].includes(job.status)) {
      throw new Error(`Job im Status „${job.status}“ kann nicht manuell als veröffentlicht bestätigt werden.`)
    }
    return this.store.save({
      ...job,
      status: "published",
      phase: "deployed",
      lastError: null,
      publishedAt: now.toISOString(),
      deployment: {
        status: "deployed",
        checkedAt: now.toISOString(),
        detail: `Manual confirmation: ${reason.trim()}`
      },
      responseMetadata: {
        ...(job.responseMetadata ?? {}),
        manualConfirmation: { at: now.toISOString(), reason: reason.trim() }
      },
      updatedAt: now.toISOString()
    })
  }

  private async runJob(job: PublicationJob): Promise<PublicationJob> {
    if (job.status === "build_pending" || job.status === "build_failed") {
      return this.runDeploymentStage(job, false)
    }
    if (job.status === "published" && job.remoteId) return job
    let resolvedText = job.text
    if (job.dependsOnBlogDeployment && job.platform !== "blog") {
      const blogJob = (await this.store.listForPost(job.postId, job.contentDate))
        .filter((candidate) => candidate.platform === "blog" && candidate.status === "published")
        .sort((left, right) => (right.publishedAt ?? right.updatedAt).localeCompare(left.publishedAt ?? left.updatedAt))[0]
      if (!blogJob?.permalink) {
        return this.store.save({
          ...job,
          phase: "waiting_dependency",
          lastError: null,
          updatedAt: new Date().toISOString()
        })
      }
      resolvedText = job.text
        .replaceAll("{{article_url}}", blogJob.permalink)
        .replaceAll("{{blog_url}}", blogJob.permalink)
    }
    const owner = `worker-${process.pid}-${randomUUID()}`
    if (!(await this.store.claimLease(job.id, owner))) {
      return (await this.store.get(job.id)) ?? job
    }
    try {
      const latest = (await this.store.get(job.id)) ?? job
      if (latest.status === "published" && latest.remoteId) return latest

      // Defense in depth: approval and revision must still be valid at execution time.
      const content = await this.loadContent(latest)
      const baseDir = getContentOutputPaths(this.outputRoot, {
        id: latest.postId,
        datum: latest.contentDate
      }).baseDir
      const fingerprint = await computeContentFingerprint(content, baseDir)
      if (content.status !== "freigegeben") {
        throw new NonRetryablePublicationError(
          `Content status changed to "${content.status}" after scheduling; re-approval is required.`
        )
      }
      if (
        !(await isPublicationApproved(
          getContentOutputPaths(this.outputRoot, {
            id: latest.postId,
            datum: latest.contentDate
          }).publicationApprovalPath,
          { ...fingerprint, platform: latest.platform }
        ))
      ) {
        throw new NonRetryablePublicationError(
          "Publication approval is missing or no longer matches the current content revision/files."
        )
      }
      if (latest.contentRevision && latest.contentRevision !== fingerprint.contentRevision) {
        throw new NonRetryablePublicationError(
          "Approved content revision changed after this job was scheduled; reschedule after review."
        )
      }

      const adapter = this.adapters.get(latest.platform)
      if (!adapter) {
        return this.store.saveClaimed(latest.id, owner, (current) => ({
          ...current,
          status: "failed",
          phase: "failed",
          lastError: `${current.platform}: kein konfigurierter Adapter.`,
          updatedAt: new Date().toISOString()
        }))
      }

      const assets = await resolvePublicationAssets(
        this.outputRoot,
        { id: latest.postId, datum: latest.contentDate } as CalendarPost,
        latest.platform,
        latest.format,
        content
      )
      const publicationAssets = await preparePublicationAssets(this.outputRoot, latest, assets)
      const processing = await this.store.saveClaimed(latest.id, owner, (current) => ({
        ...current,
        text: limitTextForPlatform(resolvedText || getPlatformText(content, current.platform), current.platform),
        assets: publicationAssets,
        status: latest.platform === "blog" ? "pushing" : "processing",
        phase: latest.platform === "blog" ? "pushing" : "validating",
        attemptCount: current.attemptCount + 1,
        lastError: null,
        updatedAt: new Date().toISOString()
      }))

      try {
        const result = await adapter.publish({
          job: processing,
          content,
          assetPaths: processing.assets.map((assetPath) =>
            resolve(this.outputRoot, processing.contentDate, processing.postId, assetPath)
          )
        })
        const pushedAt = new Date().toISOString()
        let updated = await this.store.saveClaimed(latest.id, owner, (current) => ({
          ...current,
          status: result.deployment || result.commitSha || processing.platform === "blog"
            ? "build_pending"
            : "published",
          phase: result.deployment || result.commitSha || processing.platform === "blog"
            ? "commit_pushed"
            : "deployed",
          remoteId: result.remoteId,
          remoteUrl: result.remoteUrl ?? null,
          commitSha: result.commitSha ?? (typeof result.metadata?.commitSha === "string" ? result.metadata.commitSha : null),
          permalink: result.permalink ?? result.remoteUrl ?? null,
          target: result.target ?? current.target ?? null,
          responseMetadata: {
            ...(sanitizeMetadata(result.metadata) ?? {}),
            firstPushedAt: current.responseMetadata?.firstPushedAt ?? pushedAt
          },
          deployment: result.deployment
            ? {
                ...result.deployment,
                checkedAt: result.deployment.checkedAt || pushedAt
              }
            : undefined,
          lastError: null,
          ...(result.deployment || result.commitSha || processing.platform === "blog" ? {} : { publishedAt: pushedAt }),
          updatedAt: pushedAt
        }))

        if (updated.status === "published") return updated

        if (updated.status === "build_pending" && adapter.verifyDeployment) {
          const verification = await adapter.verifyDeployment({ job: updated, content, assetPaths: [] })
          return this.applyDeploymentVerification(updated, verification, owner)
        }
        if (updated.status === "build_pending") {
          return this.applyDeploymentVerification(
            updated,
            {
              status: "pending",
              detail: "No deployment verifier is configured for this adapter; confirm manually."
            },
            owner
          )
        }
        return updated
      } catch (error) {
        const message = sanitizeErrorMessage(error)
        const nonRetryable = error instanceof NonRetryablePublicationError ||
          (error instanceof Error && (error.name === "BlogCollisionError" || /collision|protected branch/i.test(error.message)))
        return this.store.saveClaimed(latest.id, owner, (current) => {
          const exhausted = nonRetryable || current.attemptCount >= 3
          return {
            ...current,
            status: exhausted ? "failed" : "scheduled",
            phase: exhausted ? "failed" : "queued",
            lastError: message,
            updatedAt: new Date().toISOString(),
            retryHistory: [
              ...current.retryHistory,
              { at: new Date().toISOString(), error: message, attempt: current.attemptCount }
            ]
          }
        })
      }
    } finally {
      await this.store.releaseLease(job.id, owner)
    }
  }

  private async runDeploymentStage(
    job: PublicationJob,
    retryBuild: boolean,
    now = new Date()
  ): Promise<PublicationJob> {
    if (!job.commitSha && !job.remoteId) {
      return this.store.save({
        ...job,
        status: "failed",
        phase: "failed",
        lastError: "Deployment stage requires a pushed commit; no commit is recorded.",
        updatedAt: now.toISOString()
      })
    }
    const owner = `worker-${process.pid}-${randomUUID()}`
    if (!(await this.store.claimLease(job.id, owner))) {
      return (await this.store.get(job.id)) ?? job
    }
    try {
      const latest = (await this.store.get(job.id)) ?? job
      const adapter = this.adapters.get(latest.platform)
      if (!adapter) {
        return this.store.saveClaimed(latest.id, owner, (current) => ({
          ...current,
          status: "build_failed",
          phase: "build_failed",
          lastError: `${current.platform}: kein konfigurierter Adapter.`,
          updatedAt: new Date().toISOString()
        }))
      }
      const content = await this.loadContent(latest)
      const payload = {
        job: latest,
        content,
        assetPaths: latest.assets.map((assetPath) =>
          resolve(this.outputRoot, latest.contentDate, latest.postId, assetPath)
        )
      }
      let verification: DeploymentVerification
      if (retryBuild && adapter.retryDeployment) {
        verification = await adapter.retryDeployment(payload)
      } else if (adapter.verifyDeployment) {
        verification = await adapter.verifyDeployment(payload)
      } else {
        verification = { status: "pending", detail: "No deployment verifier is configured." }
      }
      return this.applyDeploymentVerification(latest, verification, owner, now)
    } finally {
      await this.store.releaseLease(job.id, owner)
    }
  }

  private async applyDeploymentVerification(
    job: PublicationJob,
    verification: DeploymentVerification,
    owner: string,
    now = new Date()
  ): Promise<PublicationJob> {
    const firstPushedAt = typeof job.responseMetadata?.firstPushedAt === "string"
      ? job.responseMetadata.firstPushedAt
      : job.updatedAt
    const timeoutMs = this.options.deploymentVerifyTimeoutMs ?? 15 * 60 * 1000
    const elapsed = now.getTime() - Date.parse(firstPushedAt)
    const timedOut = verification.timedOut || (verification.status === "pending" && elapsed > timeoutMs)
    const detail = timedOut && !verification.detail?.includes("timed out")
      ? ["Deployment verification timed out; manual reconciliation is required.", verification.detail]
          .filter(Boolean)
          .join(" ")
      : verification.detail
    const deployment: PublicationDeploymentState = {
      status: verification.status,
      checkedAt: now.toISOString(),
      detail,
      buildStatus: verification.buildStatus,
      liveUrl: verification.liveUrl,
      timedOut
    }

    if (verification.status === "deployed") {
      return this.store.saveClaimed(job.id, owner, (current) => ({
        ...current,
        status: "published",
        phase: "deployed",
        deployment,
        lastError: null,
        publishedAt: now.toISOString(),
        updatedAt: now.toISOString()
      }))
    }
    if (verification.status === "failed") {
      return this.store.saveClaimed(job.id, owner, (current) => ({
        ...current,
        status: "build_failed",
        phase: "build_failed",
        deployment,
        lastError: detail ?? "Deployment failed.",
        updatedAt: now.toISOString()
      }))
    }
    return this.store.saveClaimed(job.id, owner, (current) => ({
      ...current,
      status: "build_pending",
      phase: "build_pending",
      deployment,
      lastError: null,
      updatedAt: now.toISOString()
    }))
  }

  private async loadContent(job: PublicationJob) {
    const path = getContentOutputPaths(this.outputRoot, {
      id: job.postId,
      datum: job.contentDate
    }).contentPath
    return readContentPackage(path)
  }
}

/** Meta's Instagram and Threads image containers require JPEG-compatible image URLs. */
async function preparePublicationAssets(
  outputRoot: string,
  job: PublicationJob,
  assets: string[]
): Promise<string[]> {
  if (job.platform !== "instagram" && job.platform !== "threads") return assets
  return Promise.all(assets.map(async (assetPath) => {
    if (!/\.(png|webp)$/i.test(assetPath)) return assetPath
    const jpegPath = assetPath.replace(/\.[^.]+$/, ".jpg")
    await sharp(resolve(outputRoot, job.contentDate, job.postId, assetPath))
      .jpeg({ quality: 90, mozjpeg: true })
      .toFile(resolve(outputRoot, job.contentDate, job.postId, jpegPath))
    return jpegPath
  }))
}

export type PublicationProgressHandler = (progress: PublicationProgress) => void

export type PublicationProgress =
  | { type: "scan-complete"; due: number; total: number }
  | { type: "started"; job: PublicationJob }
  | { type: "finished"; job: PublicationJob }

async function resolvePublicationAssets(
  outputRoot: string,
  post: CalendarPost,
  platform: PublicationPlatform,
  format: string,
  content: Awaited<ReturnType<typeof readContentPackage>>
): Promise<string[]> {
  if (platform === "blog") {
    return (content.blog?.media ?? []).map((media) => media.path)
  }
  if (platform !== "facebook" && platform !== "instagram" && platform !== "mastodon" && platform !== "threads" && platform !== "bluesky" && platform !== "linkedin") return content.metadata.assets
  if (platform === "mastodon" && containsUrl(getPlatformText(content, platform))) return []
  const isTageslosung = content.source.rubric === "Tageslosungen"
  const isGrundrechte = content.source.rubric === "Grundrechte"
  const isKirchenjahr = content.source.rubric === "Kirchenjahr"
  const renderFormat = isKirchenjahr
    ? format === "story" ? "instagram-story" : "square"
    : isTageslosung
    ? platform === "instagram" && format === "story" ? "instagram-story" : "square"
    : isGrundrechte
    ? platform === "instagram" && format === "story" ? "instagram-story" : "square"
    : platform === "facebook" || platform === "mastodon" ? "facebook-mastodon" : platform === "threads" || platform === "bluesky" || platform === "linkedin" || format !== "story" ? "instagram-feed" : "instagram-story"
  const summaryPath = getContentOutputPaths(outputRoot, post).baseDir + "/render-results.json"
  const summary = await readJsonFile<{ renders?: Array<{ format?: string; image_path?: string; page_index?: number }> }>(summaryPath)
  const assets = (summary.renders ?? [])
    .filter((render) => render.format === renderFormat && typeof render.image_path === "string")
    .sort((left, right) => (left.page_index ?? 0) - (right.page_index ?? 0))
    .map((render) => render.image_path as string)
  if (assets.length === 0) throw new Error(`Keine gerenderten ${renderFormat}-Bilder für ${post.id} gefunden. Erst den Render-Schritt ausführen.`)
  return platform === "facebook" || platform === "mastodon" ? assets.slice(0, 1) : platform === "bluesky" ? assets.slice(0, 4) : assets
}

async function resolvePublicationAssetsForJob(
  outputRoot: string,
  post: CalendarPost,
  platform: PublicationPlatform,
  format: string,
  content: Awaited<ReturnType<typeof readContentPackage>>
): Promise<string[]> {
  if (platform === "blog") return (content.blog?.media ?? []).map((media) => media.path)
  const summaryPath = `${getContentOutputPaths(outputRoot, post).baseDir}/render-results.json`
  if (platform === "mastodon" && containsUrl(getPlatformText(content, platform))) return []
  if (!(await pathExists(summaryPath))) return content.metadata.assets
  return resolvePublicationAssets(outputRoot, post, platform, format, content)
}

function getPlatformText(content: Awaited<ReturnType<typeof readContentPackage>>, platform: PublicationPlatform): string {
  if (platform === "facebook") return content.platforms.facebook.text
  if (platform === "instagram") return content.platforms.instagram.caption
  if (platform === "threads") return content.platforms.bluesky?.text ?? ""
  if (platform === "mastodon") return content.platforms.mastodon.text
  if (platform === "bluesky") return content.platforms.bluesky?.text ?? ""
  if (platform === "linkedin") return content.platforms.instagram.caption
  if (platform === "blog") {
    return content.blog
      ? content.blog.excerpt.trim() || content.blog.title.trim()
      : content.editorial_core.title
  }
  return ""
}

function limitTextForPlatform(text: string, platform: PublicationPlatform): string {
  return platform === "threads" || platform === "bluesky" ? limitSocialText(text) : text
}

function sanitizeMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!metadata) return null
  const forbidden = /token|secret|password|authorization|credential/i
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !forbidden.test(key)))
}

function sanitizeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Unbekannter Veröffentlichungsfehler."
  return message
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, "https://***:***@")
    .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, "$1***")
    .replace(/(token|password|secret)=([^\s&]+)/gi, "$1=***")
    .slice(0, 1000)
}

export { getPlatformText, limitTextForPlatform }

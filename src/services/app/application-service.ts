import { createHash, randomBytes } from "node:crypto"
import { readdir } from "node:fs/promises"
import { join, relative, resolve } from "node:path"

import sharp from "sharp"

import type { RuntimeConfig } from "../../config/runtime-config.js"
import type { Calendar, CalendarPost } from "../../domain/calendar.js"
import type { ContentPackage } from "../../domain/content.js"
import { getPostsForMonth, getPostById, getWeekForDate, loadCalendarFromFile } from "../calendar/calendar-service.js"
import { calendarSchema } from "../calendar/calendar-schema.js"
import { generateContentForMonth, generateContentForPost, generateContentForWeek, type ContentGeneratorDependencies } from "../content/content-generator.js"
import { markContentAsGenerated } from "../content/content-manual.js"
import { runQaForPost, runQaForWeek } from "../content/content-qa.js"
import { contentPackageSchema } from "../content/content-schema.js"
import { assertOutputRoot, scaffoldPostById, scaffoldWeekByDate } from "../content/content-scaffolder.js"
import {
  approvePublication,
  getContentOutputPaths,
  invalidatePublicationForChangedContent,
  isPublicationApproved,
  pathExists,
  readContentPackage,
  readJsonFile,
  revokePublicationApproval,
  writeJsonFile
} from "../content/content-storage.js"
import { computeContentFingerprint } from "../content/revision.js"
import { slugifyTitle } from "../content/slug.js"
import { loadBlogConfig } from "../blog/blog-config.js"
import { mapBlogArticle } from "../blog/blog-mapping.js"
import {
  generateImagesForPost,
  generateImagesForWeek,
  generateReelImagesForPost,
  generateReelImagesForWeek
} from "../image/image-generator.js"
import type { ImageModelClient } from "../image/flux-client.js"
import type { ContentModelClient } from "../openai/openai-client.js"
import type { JsonChatModelClient } from "../review/content-chat-service.js"
import {
  appendContentChatMessage,
  applyChatRevision,
  getChatSession,
  listChatSessions,
  requestChatRevisionForApp,
  startContentChatSessionForApp
} from "./chat-wrapper.js"
import { buildPublishedFeed } from "../publishing/published-feed.js"
import { PublicationJobStore } from "../publishing/job-store.js"
import { createConfiguredAdapters, PublishingService, type PublicationPlatform } from "../publishing/index.js"
import type { PublicationAdapter, PublicationJob } from "../publishing/types.js"
import { shortenScheduledSocialText } from "../publishing/shorten-social-text.js"
import { notifyPublicationWebhook } from "../publishing/publication-webhook.js"
import { resolvePublicationPlatforms, resolvePublicationScheduledAt, updateBlogDraft, updatePostDraftPatch, type PostDraftPatch } from "./post-editor.js"
import {
  renderPostById,
  renderReelById,
  renderReelsForWeek,
  renderWeekByDate,
  type HtmlRenderClient
} from "../render/index.js"
import {
  approveReviewPost,
  exportReviewPost,
  loadReviewPost,
  loadReviewWeek,
  rescheduleReviewPost,
  storeReviewAsset,
  storeReviewReelAudioAsset,
  type ReviewUploadedFile
} from "../review/review-service.js"
import { loadContentChatSession } from "../review/content-chat-service.js"
import { scheduleTageslosungen } from "../losungen/tageslosungen-service.js"
import { scheduleKirchenjahr } from "../kirchenjahr/kirchenjahr-service.js"
import { scheduleGrundrechte } from "../grundrechte/grundrechte-service.js"
import { generatePrayer, type PrayerKind } from "../prayers/prayer-generator.js"
import { withFileLock } from "../storage/file-lock.js"
import { conflict, invalidInput, notFound, preconditionFailed, approvalRequired } from "./errors.js"

export interface ApplicationServiceDependencies extends ContentGeneratorDependencies {
  runtimeConfig: RuntimeConfig
  adapters?: Map<PublicationPlatform, PublicationAdapter>
  imageClient?: ImageModelClient
  modelClient?: ContentModelClient
  chatModelClient?: JsonChatModelClient
  pageRenderClient: HtmlRenderClient
  now?: () => Date
}

export interface Paginated<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

export interface WeekPlanPostPatch {
  postId: string
  date?: string
  publicationTime?: string
  rubric?: string
  theme?: string
  concreteIdea?: string
  goal?: string
  channels?: { social?: boolean; blog?: boolean }
}

export interface WeekPlanNewIdea {
  date: string
  rubric: string
  title: string
  concreteIdea?: string
  publicationTime?: string
  blog?: boolean
  social?: boolean
  blogExcerpt?: string
  author?: string
  slug?: string
}

export interface UpdateWeekPlanInput {
  date: string
  expectedRevision: string
  focus?: string
  postPatches?: WeekPlanPostPatch[]
  newIdeas?: WeekPlanNewIdea[]
  scaffoldNewIdeas?: boolean
}

export class ApplicationService {
  readonly outputRoot: string
  readonly calendarPath: string
  readonly runtimeConfig: RuntimeConfig
  readonly adapters: Map<PublicationPlatform, PublicationAdapter>
  readonly publishing: PublishingService
  readonly jobs: PublicationJobStore
  private readonly now: () => Date

  constructor(private readonly dependencies: ApplicationServiceDependencies) {
    this.runtimeConfig = dependencies.runtimeConfig
    this.outputRoot = dependencies.runtimeConfig.outputDir
    this.calendarPath = dependencies.runtimeConfig.calendarPath
    this.adapters = dependencies.adapters ?? createConfiguredAdapters()
    this.publishing = new PublishingService(this.outputRoot, this.adapters, undefined, {
      deploymentVerifyTimeoutMs: 15 * 60 * 1000
    })
    this.jobs = new PublicationJobStore(this.outputRoot)
    this.now = dependencies.now ?? (() => new Date())
  }

  private async calendar(): Promise<Calendar> {
    return loadCalendarFromFile(this.calendarPath)
  }

  private withContentLock<T>(work: () => Promise<T>): Promise<T> {
    return withFileLock(join(this.outputRoot, ".writes", "content"), work)
  }

  private async fingerprint(content: ContentPackage, baseDir: string) {
    return computeContentFingerprint(content, baseDir)
  }

  private async assertExpectedRevision(
    content: ContentPackage,
    baseDir: string,
    expectedRevision?: string
  ): Promise<void> {
    if (!expectedRevision) return
    const fingerprint = await this.fingerprint(content, baseDir)
    if (fingerprint.contentRevision !== expectedRevision) {
      throw conflict("Content revision is stale; reload the post and retry.", {
        expectedRevision,
        currentRevision: fingerprint.contentRevision
      })
    }
  }

  // ---------------------------------------------------------------------------
  // Discovery and planning
  // ---------------------------------------------------------------------------

  async listWeeks(options: { month?: string; limit?: number; offset?: number } = {}) {
    const calendar = await this.calendar()
    const filtered = options.month
      ? calendar.wochen.filter((week) => week.zeitraum.von.slice(0, 7) === options.month || week.zeitraum.bis.slice(0, 7) === options.month)
      : calendar.wochen
    return paginate(
      filtered.map((week) => ({
        id: week.id,
        isoKw: week.iso_kw,
        startDate: week.zeitraum.von,
        endDate: week.zeitraum.bis,
        focus: week.redaktioneller_fokus,
        postCount: week.beitraege.length,
        posts: week.beitraege.map((post) => ({
          postId: post.id,
          date: post.datum,
          weekday: post.wochentag,
          rubric: post.rubrik,
          theme: post.thema,
          status: post.status
        }))
      })),
      options
    )
  }

  async getWeek(date: string) {
    const calendar = await this.calendar()
    const overview = await loadReviewWeek(calendar, date, this.outputRoot)
    return {
      selectedWeek: overview.selectedWeek,
      weekOptions: overview.weekOptions.map((week) => ({
        id: week.id,
        startDate: week.startDate,
        endDate: week.endDate
      }))
    }
  }

  async listMonth(month: string) {
    const calendar = await this.calendar()
    const posts = getPostsForMonth(calendar, month)
    return { month, posts: await Promise.all(posts.map((post) => this.postSummary(calendar, post))) }
  }

  async searchPosts(input: {
    query?: string
    rubric?: string
    channel?: "blog" | "social"
    dateFrom?: string
    dateTo?: string
    limit?: number
    offset?: number
  }) {
    const calendar = await this.calendar()
    const query = input.query?.trim().toLowerCase() ?? ""
    const allPosts = calendar.wochen.flatMap((week) => week.beitraege)
    const matches: Array<{ post: CalendarPost; content?: ContentPackage }> = []
    for (const post of allPosts) {
      if (input.rubric && post.rubrik.toLowerCase() !== input.rubric.toLowerCase()) continue
      if (input.dateFrom && post.datum < input.dateFrom) continue
      if (input.dateTo && post.datum > input.dateTo) continue
      const contentPath = getContentOutputPaths(this.outputRoot, post).contentPath
      let content: ContentPackage | undefined
      if (await pathExists(contentPath)) {
        try { content = await readContentPackage(contentPath) } catch { content = undefined }
      }
      if (input.channel === "blog" && !content?.blog && !post.blog && !post.channels?.blog) continue
      if (input.channel === "social" && (content?.channels?.social === false || post.channels?.social === false)) continue
      if (query) {
        const haystack = [
          post.id, post.thema, post.rubrik, post.konkrete_idee,
          content?.editorial_core.title ?? "",
          content?.editorial_core.main_message ?? "",
          content?.blog?.title ?? "",
          content?.blog?.excerpt ?? "",
          content?.blog?.body.slice(0, 5000) ?? "",
          ...(content?.blog?.tags ?? []),
          ...(content?.blog?.categories ?? [])
        ].join("\n").toLowerCase()
        if (!haystack.includes(query)) continue
      }
      matches.push({ post, content })
    }
    return paginate(
      await Promise.all(matches.map(({ post, content }) => this.postSummary(calendar, post, content))),
      input
    )
  }

  async listTopics() {
    const calendar = await this.calendar()
    const topics = new Map<string, { topic: string; rubric: string; postCount: number; postIds: string[] }>()
    for (const week of calendar.wochen) {
      for (const post of week.beitraege) {
        const key = `${post.rubrik}::${post.thema}`
        const entry = topics.get(key) ?? { topic: post.thema, rubric: post.rubrik, postCount: 0, postIds: [] }
        entry.postCount += 1
        entry.postIds.push(post.id)
        topics.set(key, entry)
      }
    }
    return [...topics.values()].sort((left, right) => right.postCount - left.postCount || left.topic.localeCompare(right.topic))
  }

  async getPost(postId: string) {
    const calendar = await this.calendar()
    const post = getPostById(calendar, postId)
    const contentPaths = getContentOutputPaths(this.outputRoot, post)
    const contentExists = await pathExists(contentPaths.contentPath)
    const postMetadata = {
      postId: post.id,
      date: post.datum,
      weekday: post.wochentag,
      rubric: post.rubrik,
      theme: post.thema,
      concreteIdea: post.konkrete_idee,
      publicationTime: post.veroeffentlichungszeit ?? "",
      calendarStatus: post.status,
      blog: post.blog,
      channels: post.channels
    }
    if (!contentExists) {
      return {
        post: postMetadata,
        contentExists: false,
        content: null,
        contentRevision: null,
        filesDigest: null,
        workflow: {
          contentGenerated: false,
          exportGenerated: false,
          imagesGenerated: false,
          qaReadyForApproval: false,
          qaRun: false,
          reelImagesGenerated: false,
          reelRendered: false,
          rendered: false,
          scaffolded: false
        },
        qaSummary: null,
        publicationApproval: null,
        publicationApproved: false,
        publicationJobs: (await this.jobs.listForPost(postId, post.datum)).map((job) => sanitizeJob(job, this.outputRoot)),
        assets: [],
        previews: { renders: [], images: [], reel: null },
        links: {
          review: `/posts/${encodeURIComponent(postId)}`,
          publicBaseUrl: this.runtimeConfig.publicBaseUrl ?? null
        }
      }
    }
    const detail = await loadReviewPost(calendar, postId, this.outputRoot)
    const fingerprint = await this.fingerprint(detail.content, getContentOutputPaths(this.outputRoot, detail.post).baseDir)
    return {
      post: postMetadata,
      contentExists: true,
      content: detail.content,
      contentRevision: fingerprint.contentRevision,
      filesDigest: fingerprint.filesDigest,
      workflow: detail.workflow,
      qaSummary: await readOptionalJson(join(contentPaths.baseDir, "qa-results.json")),
      publicationApproval: await readOptionalJson(contentPaths.publicationApprovalPath),
      publicationApproved: detail.publicationApproved,
      publicationJobs: detail.publicationJobs.map((job) => sanitizeJob(job, this.outputRoot)),
      assets: detail.content.metadata.assets.map((assetPath) => ({
        path: assetPath,
        href: `/files/${encodeURIComponent(detail.post.datum)}/${encodeURIComponent(detail.post.id)}/${assetPath.split("/").map(encodeURIComponent).join("/")}`
      })),
      previews: {
        renders: detail.renderPreviewPaths,
        images: detail.imagePreviewPaths,
        reel: detail.reelPreviewPath ?? null
      },
      links: {
        review: `/posts/${encodeURIComponent(postId)}`,
        publicBaseUrl: this.runtimeConfig.publicBaseUrl ?? null
      }
    }
  }

  async getPostStatus(postId: string) {
    const calendar = await this.calendar()
    const post = getPostById(calendar, postId)
    const paths = getContentOutputPaths(this.outputRoot, post)
    const exists = await pathExists(paths.contentPath)
    if (!exists) {
      return { postId, date: post.datum, contentExists: false, status: post.status, publicationApproved: false }
    }
    const content = await readContentPackage(paths.contentPath)
    const fingerprint = await this.fingerprint(content, paths.baseDir)
    const approval = await readOptionalJson<Record<string, unknown>>(paths.publicationApprovalPath)
    const qa = await readOptionalJson<Record<string, unknown>>(join(paths.baseDir, "qa-results.json"))
    return {
      postId,
      date: post.datum,
      contentExists: true,
      status: content.status,
      contentRevision: fingerprint.contentRevision,
      filesDigest: fingerprint.filesDigest,
      qa: qa ? { readyForApproval: qa.ready_for_approval, errors: qa.errors, warnings: qa.warnings, contentRevision: qa.content_revision } : null,
      publicationApproval: approval ?? null,
      publicationApproved: await isPublicationApproved(paths.publicationApprovalPath, fingerprint),
      jobs: (await this.jobs.listForPost(postId, post.datum)).map((job) => sanitizeJob(job, this.outputRoot))
    }
  }

  private async postSummary(calendar: Calendar, post: CalendarPost, preloaded?: ContentPackage) {
    const paths = getContentOutputPaths(this.outputRoot, post)
    let content = preloaded
    if (!content && await pathExists(paths.contentPath)) {
      try { content = await readContentPackage(paths.contentPath) } catch { content = undefined }
    }
    const jobs = await this.jobs.listForPost(post.id, post.datum).catch(() => [])
    return {
      postId: post.id,
      date: post.datum,
      weekday: post.wochentag,
      rubric: post.rubrik,
      theme: content?.editorial_core.title || post.thema,
      calendarTheme: post.thema,
      status: content?.status ?? post.status,
      contentExists: Boolean(content),
      hasBlog: Boolean(content?.blog || post.blog),
      channels: content?.channels ?? post.channels ?? null,
      contentRevision: content ? (await this.fingerprint(content, paths.baseDir)).contentRevision : null,
      publicationJobs: jobs.length,
      publicationApproved: await isPublicationApproved(paths.publicationApprovalPath)
    }
  }

  async getPlan() {
    const calendar = await this.calendar()
    return { document: calendar, revision: computeCalendarRevision(calendar) }
  }

  async validatePlanDocument(document: unknown) {
    const result = calendarSchema.safeParse(document)
    if (result.success) {
      return { valid: true, errors: [], weeks: result.data.wochen.length, posts: result.data.wochen.reduce((n, w) => n + w.beitraege.length, 0) }
    }
    return {
      valid: false,
      errors: result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }))
    }
  }

  async savePlanDocument(document: unknown, expectedRevision?: string) {
    const parsed = calendarSchema.parse(document)
    return this.withContentLock(async () => {
      const current = await loadCalendarFromFile(this.calendarPath)
      if (expectedRevision && computeCalendarRevision(current) !== expectedRevision) {
        throw conflict("Calendar revision is stale; reload the plan and retry.", {
          currentRevision: computeCalendarRevision(current)
        })
      }
      await writeJsonFile(this.calendarPath, parsed)
      return { document: parsed, revision: computeCalendarRevision(parsed) }
    })
  }

  async updateWeekPlan(input: UpdateWeekPlanInput) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const currentRevision = computeCalendarRevision(calendar)
      if (currentRevision !== input.expectedRevision) {
        throw conflict("Calendar revision is stale; reload the plan and retry.", {
          expectedRevision: input.expectedRevision,
          currentRevision
        })
      }
      const selectedWeek = getWeekForDate(calendar, input.date)
      const next = structuredClone(calendar)
      const week = next.wochen.find((entry) => entry.id === selectedWeek.id)
      if (!week) throw notFound(`Week "${selectedWeek.id}" not found.`)
      if (input.focus !== undefined) week.redaktioneller_fokus = input.focus

      const updatedPostIds: string[] = []
      for (const patch of input.postPatches ?? []) {
        if (updatedPostIds.includes(patch.postId)) {
          throw invalidInput(`Duplicate postId "${patch.postId}" in postPatches.`)
        }
        const post = week.beitraege.find((entry) => entry.id === patch.postId)
        if (!post) throw invalidInput(`Post "${patch.postId}" is not part of week "${week.id}".`)
        if (patch.date !== undefined) {
          if (patch.date < week.zeitraum.von || patch.date > week.zeitraum.bis) {
            throw invalidInput(`Date "${patch.date}" is outside selected week "${week.id}".`)
          }
          if (patch.date !== post.datum) {
            const contentPath = getContentOutputPaths(this.outputRoot, post).contentPath
            if (await pathExists(contentPath)) {
              throw conflict("Cannot change the date of a post with existing content via update_week_plan; use move_post.")
            }
            post.datum = patch.date
            post.wochentag = germanWeekday(patch.date)
          }
        }
        if (patch.publicationTime !== undefined) {
          post.veroeffentlichungszeit = patch.publicationTime
          post.redaktionsfelder.veroeffentlichungszeit = patch.publicationTime
        }
        if (patch.rubric !== undefined) post.rubrik = patch.rubric
        if (patch.theme !== undefined) post.thema = patch.theme
        if (patch.concreteIdea !== undefined) post.konkrete_idee = patch.concreteIdea
        if (patch.goal !== undefined) post.ziel = patch.goal
        if (patch.channels !== undefined) {
          post.channels = {
            ...(post.channels ?? {}),
            ...(patch.channels.social !== undefined ? { social: patch.channels.social } : {}),
            ...(patch.channels.blog !== undefined ? { blog: patch.channels.blog } : {})
          }
        }
        updatedPostIds.push(patch.postId)
      }

      const addedPostIds: string[] = []
      for (const idea of input.newIdeas ?? []) {
        if (idea.date < week.zeitraum.von || idea.date > week.zeitraum.bis) {
          throw invalidInput(`New idea date "${idea.date}" is outside selected week "${week.id}".`)
        }
        const id = nextPostId(next)
        const post = buildIdeaPostRecord(id, idea)
        const insertionIndex = week.beitraege.findIndex((entry) => entry.datum > post.datum)
        if (insertionIndex < 0) week.beitraege.push(post as never)
        else week.beitraege.splice(insertionIndex, 0, post as never)
        addedPostIds.push(id)
      }
      if ((input.newIdeas?.length ?? 0) > 0) {
        next.meta.umfang.beitraege = next.wochen.reduce((sum, entry) => sum + entry.beitraege.length, 0)
      }
      const validated = calendarSchema.parse(next)
      await writeJsonFile(this.calendarPath, validated)
      const scaffoldedPostIds: string[] = []
      if (input.scaffoldNewIdeas === true) {
        for (const id of addedPostIds) {
          await scaffoldPostById(validated, id, this.outputRoot)
          scaffoldedPostIds.push(id)
        }
      }
      return {
        week: validated.wochen.find((entry) => entry.id === week.id),
        revision: computeCalendarRevision(validated),
        updatedPostIds,
        addedPostIds,
        scaffoldedPostIds
      }
    })
  }

  async createIdea(input: {
    weekDate: string
    date: string
    rubric: string
    title: string
    blog?: boolean
    social?: boolean
    blogExcerpt?: string
    author?: string
    slug?: string
  }) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const week = getWeekForDate(calendar, input.weekDate)
      if (input.date < week.zeitraum.von || input.date > week.zeitraum.bis) {
        throw invalidInput("Date is outside the selected week.")
      }
      const id = nextPostId(calendar)
      const post = buildIdeaPostRecord(id, input)
      week.beitraege.push(post as never)
      calendar.meta.umfang.beitraege = calendar.wochen.reduce((sum, entry) => sum + entry.beitraege.length, 0)
      await writeJsonFile(this.calendarPath, calendar)
      await scaffoldPostById(calendar, id, this.outputRoot)
      return this.getPost(id)
    })
  }

  async movePost(postId: string, input: { date: string; position?: number }) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      await rescheduleReviewPost(calendar, postId, this.outputRoot, this.calendarPath, input)
      return this.getPost(postId)
    })
  }

  async deletePost(postId: string, confirm: boolean) {
    if (!confirm) throw invalidInput("Deleting a post requires confirm=true.")
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const week = getWeekForDate(calendar, post.datum)
      if (week.beitraege.length <= 1) throw conflict("The last post of a week cannot be deleted.")
      week.beitraege = week.beitraege.filter((entry) => entry.id !== postId)
      calendar.meta.umfang.beitraege = calendar.wochen.reduce((sum, entry) => sum + entry.beitraege.length, 0)
      await writeJsonFile(this.calendarPath, calendar)
      await import("node:fs/promises").then(({ rm }) =>
        rm(join(this.outputRoot, post.datum, post.id), { recursive: true, force: true })
      )
      return { postId, deleted: true }
    })
  }

  // ---------------------------------------------------------------------------
  // Content authoring and structured editing
  // ---------------------------------------------------------------------------

  async scaffoldPost(postId: string) {
    const calendar = await this.calendar()
    return this.withContentLock(async () => {
      const result = await scaffoldPostById(calendar, postId, this.outputRoot)
      return { postId, outputRef: relative(this.outputRoot, result.outputPath), content: result.content }
    })
  }

  async scaffoldWeek(date: string) {
    const calendar = await this.calendar()
    return this.withContentLock(async () => {
      const results = await scaffoldWeekByDate(calendar, date, this.outputRoot)
      return results.map((result) => ({ postId: result.content.id, outputRef: relative(this.outputRoot, result.outputPath), content: result.content }))
    })
  }

  async generatePost(postId: string, options: { dryRun?: boolean; force?: boolean; model?: string; language?: string } = {}) {
    assertOutputRoot(this.outputRoot)
    const calendar = await this.calendar()
    return this.withContentLock(async () => {
      if (options.force) {
        const post = getPostById(calendar, postId)
        await invalidatePublicationForChangedContent(this.outputRoot, post, "Inhalt wurde neu generiert.")
      }
      return generateContentForPost(calendar, postId, {
        dryRun: options.dryRun ?? false,
        force: options.force ?? false,
        language: options.language ?? "de",
        model: options.model ?? this.runtimeConfig.openAiModel,
        outputRoot: this.outputRoot
      }, this.dependencies)
    })
  }

  async generateWeek(date: string, options: { dryRun?: boolean; force?: boolean; model?: string; language?: string } = {}) {
    assertOutputRoot(this.outputRoot)
    const calendar = await this.calendar()
    return this.withContentLock(async () =>
      generateContentForWeek(calendar, date, {
        dryRun: options.dryRun ?? false,
        force: options.force ?? false,
        language: options.language ?? "de",
        model: options.model ?? this.runtimeConfig.openAiModel,
        outputRoot: this.outputRoot
      }, this.dependencies)
    )
  }

  async generateMonth(month: string, options: { dryRun?: boolean; force?: boolean; model?: string; language?: string } = {}) {
    assertOutputRoot(this.outputRoot)
    const calendar = await this.calendar()
    return this.withContentLock(async () =>
      generateContentForMonth(calendar, month, {
        dryRun: options.dryRun ?? false,
        force: options.force ?? false,
        language: options.language ?? "de",
        model: options.model ?? this.runtimeConfig.openAiModel,
        outputRoot: this.outputRoot
      }, this.dependencies)
    )
  }

  async markGenerated(postId: string) {
    const calendar = await this.calendar()
    return this.withContentLock(async () =>
      markContentAsGenerated(calendar, postId, this.outputRoot)
    )
  }

  async getContentJson(postId: string) {
    const calendar = await this.calendar()
    const post = getPostById(calendar, postId)
    const paths = getContentOutputPaths(this.outputRoot, post)
    const content = await readContentPackage(paths.contentPath)
    const fingerprint = await this.fingerprint(content, paths.baseDir)
    return { postId, document: content, contentRevision: fingerprint.contentRevision, filesDigest: fingerprint.filesDigest }
  }

  async updatePost(postId: string, patch: PostDraftPatch, expectedRevision?: string) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const existing = await readContentPackage(paths.contentPath)
      await this.assertExpectedRevision(existing, paths.baseDir, expectedRevision)
      const updated = updatePostDraftPatch(existing, patch)
      const validated = contentPackageSchema.parse(updated)
      await writeJsonFile(paths.contentPath, validated)
      await invalidatePublicationForChangedContent(this.outputRoot, post, "Inhalt wurde bearbeitet.")
      const fingerprint = await this.fingerprint(validated, paths.baseDir)
      return { postId, content: validated, contentRevision: fingerprint.contentRevision, filesDigest: fingerprint.filesDigest }
    })
  }

  async updateBlog(postId: string, blog: unknown, channels: { social?: boolean; blog?: boolean } | undefined, expectedRevision?: string) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const existing = await readContentPackage(paths.contentPath)
      await this.assertExpectedRevision(existing, paths.baseDir, expectedRevision)
      const updated = updateBlogDraft(existing, blog, channels)
      const validated = contentPackageSchema.parse(updated)
      await writeJsonFile(paths.contentPath, validated)
      await invalidatePublicationForChangedContent(this.outputRoot, post, "Blog-Artikel wurde bearbeitet.")
      const fingerprint = await this.fingerprint(validated, paths.baseDir)
      return { postId, content: validated, contentRevision: fingerprint.contentRevision, filesDigest: fingerprint.filesDigest }
    })
  }

  async saveContentJson(postId: string, document: unknown, expectedRevision?: string) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const existing = await readContentPackage(paths.contentPath)
      await this.assertExpectedRevision(existing, paths.baseDir, expectedRevision)
      const candidate = document as Record<string, unknown>
      if (candidate.id !== postId) throw invalidInput("content.json id must match the requested postId.")
      // Never allow a direct JSON edit to bypass QA/publication approval boundaries.
      const currentStatus = existing.status
      const safeDocument = {
        ...candidate,
        status: currentStatus === "verworfen" ? "verworfen" : "in Arbeit",
        qa: { ...(existing.qa ?? {}), approved: false }
      }
      const validated = contentPackageSchema.parse(safeDocument) as ContentPackage
      await writeJsonFile(paths.contentPath, validated)
      await invalidatePublicationForChangedContent(this.outputRoot, post, "content.json wurde bearbeitet.")
      const fingerprint = await this.fingerprint(validated, paths.baseDir)
      return { postId, document: validated, contentRevision: fingerprint.contentRevision, filesDigest: fingerprint.filesDigest }
    })
  }

  async exportPost(postId: string) {
    const calendar = await this.calendar()
    const result = await exportReviewPost(calendar, postId, this.outputRoot)
    return {
      postId,
      fileName: result.fileName,
      href: `/api/posts/${encodeURIComponent(postId)}/export`,
      exportRef: relative(this.outputRoot, result.exportPath),
      exportPath: result.exportPath
    }
  }

  async deleteAsset(postId: string, assetPath: string, expectedRevision?: string) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const content = await readContentPackage(paths.contentPath)
      await this.assertExpectedRevision(content, paths.baseDir, expectedRevision)
      const normalized = assetPath.replace(/^\/+/, "")
      if (!normalized.startsWith("assets/") || normalized.includes("..")) throw invalidInput("Invalid asset path.")
      if (!content.metadata.assets.includes(normalized)) throw notFound("Asset not found on this post.")
      await import("node:fs/promises").then(({ unlink }) => unlink(resolve(paths.baseDir, normalized)))
      const updated = contentPackageSchema.parse({
        ...content,
        metadata: { ...content.metadata, assets: content.metadata.assets.filter((value) => value !== normalized) },
        blog: content.blog
          ? { ...content.blog, media: content.blog.media.filter((media) => media.path !== normalized) }
          : undefined
      }) as ContentPackage
      await writeJsonFile(paths.contentPath, updated)
      await invalidatePublicationForChangedContent(this.outputRoot, post, "Asset wurde gelöscht.")
      const fingerprint = await this.fingerprint(updated, paths.baseDir)
      return { postId, deleted: normalized, contentRevision: fingerprint.contentRevision, filesDigest: fingerprint.filesDigest }
    })
  }

  async uploadAsset(
    postId: string,
    input: {
      assetKind: "background-1.91x1" | "background-4x5" | "background-9x16" | "reel-audio" | "reel-shot"
      fileName: string
      mimeType: string
      base64: string
      imageCredits?: string
      isAi?: boolean
      reelShotIndex?: number
    },
    expectedRevision?: string
  ) {
    const maxBytes = this.runtimeConfig.uploadMaxBytes ?? 25 * 1024 * 1024
    const buffer = decodeBase64Input(input.base64, maxBytes)
    const file: ReviewUploadedFile = { buffer, fileName: safeFileName(input.fileName), mimeType: input.mimeType }
    const isAudio = input.assetKind === "reel-audio"
    if (isAudio) {
      if (!/^audio\/(mpeg|mp4|wav|x-wav|ogg|webm)$/i.test(input.mimeType) && !/\.(mp3|m4a|wav|ogg|webm)$/i.test(input.fileName)) {
        throw invalidInput("Unsupported audio file type.")
      }
    } else {
      if (!/^image\/(png|jpeg|webp)$/i.test(input.mimeType)) {
        throw invalidInput("Unsupported image media type. Use image/png, image/jpeg or image/webp.")
      }
      try {
        const metadata = await sharp(buffer).metadata()
        if ((metadata.width ?? 0) < 1 || (metadata.height ?? 0) < 1 || (metadata.width ?? 0) > 12000 || (metadata.height ?? 0) > 12000) {
          throw invalidInput("Image dimensions are invalid or too large.")
        }
      } catch (error) {
        if (error instanceof Error && error.name === "DomainError") throw error
        throw invalidInput("Uploaded image data is invalid.")
      }
    }
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const content = await readContentPackage(paths.contentPath)
      await this.assertExpectedRevision(content, paths.baseDir, expectedRevision)
      const stored = isAudio
        ? await storeReviewReelAudioAsset(calendar, postId, this.outputRoot, file)
        : await storeReviewAsset(calendar, postId, this.outputRoot, {
            assetKind: input.assetKind as Exclude<typeof input.assetKind, "reel-audio">,
            file,
            imageCredits: input.imageCredits,
            isAi: input.isAi,
            reelShotIndex: input.reelShotIndex
          })
      const updated = await readContentPackage(paths.contentPath)
      const fingerprint = await this.fingerprint(updated, paths.baseDir)
      return {
        postId,
        storedRef: relative(paths.baseDir, stored),
        href: `/files/${encodeURIComponent(post.datum)}/${encodeURIComponent(post.id)}/${relative(paths.baseDir, stored).split("/").map(encodeURIComponent).join("/")}`,
        assets: updated.metadata.assets,
        contentRevision: fingerprint.contentRevision,
        filesDigest: fingerprint.filesDigest
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Specialized generators and QA/approval
  // ---------------------------------------------------------------------------

  async generatePrayer(input: { kind: PrayerKind; date?: string; dryRun?: boolean; force?: boolean; model?: string; language?: string }) {
    return generatePrayer({
      calendarPath: this.calendarPath,
      date: input.date,
      dryRun: input.dryRun ?? false,
      force: input.force ?? false,
      kind: input.kind,
      language: input.language ?? "de",
      model: input.model ?? this.runtimeConfig.openAiModel,
      outputRoot: this.outputRoot,
      publicationTimezone: this.runtimeConfig.publicationTimezone
    }, this.dependencies)
  }

  async scheduleTageslosungen(input: { year: number; force?: boolean; progress?: (message: string) => void }) {
    const result = await scheduleTageslosungen({
      assetsRoot: resolve("assets/losungen"),
      force: input.force ?? false,
      outputRoot: this.outputRoot,
      platforms: this.runtimeConfig.publicationPlatforms,
      publicationTimezone: this.runtimeConfig.publicationTimezone,
      sourceRoot: resolve("assets/losungen"),
      year: input.year
    }, {
      pageRenderClient: this.dependencies.pageRenderClient,
      now: this.dependencies.now,
      onProgress: (event) => input.progress?.(event.type)
    })
    return result
  }

  async scheduleKirchenjahr(input: { year: number; force?: boolean; progress?: (message: string) => void }) {
    return scheduleKirchenjahr({
      force: input.force ?? false,
      outputRoot: this.outputRoot,
      platforms: this.runtimeConfig.publicationPlatforms,
      publicationTimezone: this.runtimeConfig.publicationTimezone,
      year: input.year
    }, {
      pageRenderClient: this.dependencies.pageRenderClient,
      now: this.dependencies.now,
      onProgress: (event) => input.progress?.(event.type)
    })
  }

  async scheduleGrundrechte(input: { year: number; startDate: string; force?: boolean; progress?: (message: string) => void }) {
    return scheduleGrundrechte({
      assetsRoot: resolve("assets/grundrechte"),
      force: input.force ?? false,
      outputRoot: this.outputRoot,
      platforms: this.runtimeConfig.publicationPlatforms,
      publicationTimezone: this.runtimeConfig.publicationTimezone,
      sourcePath: resolve("assets/grundrechte/zur-erinnerung.json"),
      startDate: input.startDate,
      year: input.year
    }, {
      pageRenderClient: this.dependencies.pageRenderClient,
      now: this.dependencies.now,
      onProgress: (event) => input.progress?.(event.type)
    })
  }

  async runQaPost(postId: string) {
    const calendar = await this.calendar()
    return this.withContentLock(async () =>
      runQaForPost(calendar, postId, this.outputRoot)
    )
  }

  async runQaWeek(date: string) {
    const calendar = await this.calendar()
    return runQaForWeek(calendar, date, this.outputRoot)
  }

  async getQa(postId: string) {
    const calendar = await this.calendar()
    const post = getPostById(calendar, postId)
    const paths = getContentOutputPaths(this.outputRoot, post)
    const qa = await readOptionalJson(join(paths.baseDir, "qa-results.json"))
    if (!qa) return { postId, available: false }
    return { postId, available: true, qa }
  }

  async approvePost(postId: string) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const content = await approveReviewPost(calendar, postId, this.outputRoot)
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const fingerprint = await this.fingerprint(content, paths.baseDir)
      return { postId, status: content.status, contentRevision: fingerprint.contentRevision }
    })
  }

  async transitionPostStatus(postId: string, targetStatus: "in Arbeit" | "zur Prüfung" | "verworfen", reason?: string) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const content = await readContentPackage(paths.contentPath)
      const allowed = allowedTransitionsFor(content.status)
      if (!allowed.includes(targetStatus)) {
        throw conflict(`Status transition from "${content.status}" to "${targetStatus}" is not allowed.`)
      }
      if (targetStatus === "verworfen" && !reason?.trim()) {
        throw invalidInput("Discarding a post requires a reason.")
      }
      const updated = contentPackageSchema.parse({
        ...content,
        status: targetStatus,
        qa: { ...content.qa, approved: false }
      }) as ContentPackage
      await writeJsonFile(paths.contentPath, updated)
      await invalidatePublicationForChangedContent(this.outputRoot, post, reason?.trim() || `Status auf "${targetStatus}" gesetzt.`)
      const fingerprint = await this.fingerprint(updated, paths.baseDir)
      return { postId, previousStatus: content.status, status: targetStatus, contentRevision: fingerprint.contentRevision }
    })
  }

  /** Explicit, recorded override for QA failures; callers must hold approval authority. */
  async overrideApprovePost(postId: string, reason: string) {
    if (!reason.trim()) throw invalidInput("An explicit reason is required for a QA override.")
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const content = await approveReviewPost(calendar, postId, this.outputRoot, { force: true })
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const qaPath = join(paths.baseDir, "qa-results.json")
      const qa = await readOptionalJson<Record<string, unknown>>(qaPath)
      if (qa) {
        await writeJsonFile(qaPath, {
          ...qa,
          override: { at: this.now().toISOString(), reason: reason.trim() }
        })
      }
      const fingerprint = await this.fingerprint(content, paths.baseDir)
      return { postId, status: content.status, contentRevision: fingerprint.contentRevision, overridden: true, reason: reason.trim() }
    })
  }

  async revokeQaApproval(postId: string, reason: string) {
    if (!reason.trim()) throw invalidInput("A reason is required to revoke QA approval.")
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const content = await readContentPackage(paths.contentPath)
      const updated = contentPackageSchema.parse({
        ...content,
        status: "in Arbeit",
        qa: { ...content.qa, approved: false }
      }) as ContentPackage
      await writeJsonFile(paths.contentPath, updated)
      await invalidatePublicationForChangedContent(this.outputRoot, post, `QA-Freigabe widerrufen: ${reason.trim()}`)
      const qaPath = join(paths.baseDir, "qa-results.json")
      const qa = await readOptionalJson<Record<string, unknown>>(qaPath)
      if (qa) {
        await writeJsonFile(qaPath, {
          ...qa,
          ready_for_approval: false,
          approval_revoked: { at: this.now().toISOString(), reason: reason.trim() }
        })
      }
      return { postId, status: updated.status, revoked: true }
    })
  }

  async approvePublication(postId: string, options: { platforms?: PublicationPlatform[]; force?: boolean; allowUpdate?: boolean } = {}) {
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      const content = await readContentPackage(paths.contentPath)
      if (content.status !== "freigegeben" && !options.force) {
        throw approvalRequired("Content must be approved (freigegeben) before publication approval.")
      }
      const configuredPlatforms = options.platforms ?? resolvePublicationPlatforms(this.runtimeConfig.publicationPlatforms)
      const platforms = configuredPlatforms.filter((platform) =>
        (platform !== "blog" || Boolean(content.blog)) &&
        !(content.channels?.social === false && platform !== "blog")
      )
      await approvePublication(paths.publicationApprovalPath, {
        content,
        baseDir: paths.baseDir,
        ...(platforms.length > 0 ? { destinations: platforms } : {})
      })
      const fingerprint = await this.fingerprint(content, paths.baseDir)
      const scheduled: Array<{ platform: PublicationPlatform; jobId: string; scheduledAt: string | null; status: string }> = []
      for (const platform of platforms) {
        const at = resolvePublicationScheduledAt(
          post.datum,
          content.blog?.publication_date === post.datum ? undefined : post.veroeffentlichungszeit,
          this.runtimeConfig,
          platform
        )
        const job = await this.publishing.schedulePost(
          calendar,
          postId,
          platform,
          at,
          platform === "blog" ? "default" : "default",
          this.runtimeConfig.publicationTimezone,
          { force: options.force, allowUpdate: options.allowUpdate ?? true }
        )
        scheduled.push({ platform, jobId: job.id, scheduledAt: job.scheduledAt, status: job.status })
      }
      return {
        postId,
        publicationApproved: true,
        contentRevision: fingerprint.contentRevision,
        filesDigest: fingerprint.filesDigest,
        approvalRef: relative(this.outputRoot, paths.publicationApprovalPath),
        scheduled
      }
    })
  }

  async revokePublication(postId: string, reason: string) {
    if (!reason.trim()) throw invalidInput("A reason is required to revoke publication approval.")
    return this.withContentLock(async () => {
      const calendar = await this.calendar()
      const post = getPostById(calendar, postId)
      const paths = getContentOutputPaths(this.outputRoot, post)
      await revokePublicationApproval(paths.publicationApprovalPath)
      const jobs = await this.jobs.list()
      let removed = 0
      for (const job of jobs) {
        if (job.postId === postId && !["processing", "pushing", "build_pending", "published"].includes(job.status)) {
          await this.jobs.remove(job.id)
          removed++
        }
      }
      const journalPath = join(this.outputRoot, "publication-approval-audit.json")
      const journal = await readOptionalJson<unknown[]>(journalPath) ?? []
      await writeJsonFile(journalPath, [...journal, { at: this.now().toISOString(), postId, action: "revoke-publication", reason: reason.trim(), removedJobs: removed }].slice(-200))
      return { postId, publicationApproved: false, removedJobs: removed }
    })
  }

  // ---------------------------------------------------------------------------
  // Chat and revisions
  // ---------------------------------------------------------------------------

  async startChat(input: { contextType: "post" | "week" | "plan"; postId?: string; weekDate?: string; planPath?: string; prompt?: string; model?: string }) {
    const calendar = await this.calendar()
    const sessionInput = input.contextType === "post"
      ? { contextType: "post" as const, postId: input.postId ?? "" }
      : input.contextType === "week"
        ? { contextType: "week" as const, weekDate: input.weekDate ?? "" }
        : { contextType: "plan" as const, planPath: input.planPath ?? this.calendarPath }
    return startContentChatSessionForApp(sessionInput, {
      initialPrompt: input.prompt,
      model: input.model ?? this.runtimeConfig.openAiModel
    }, { calendar, modelClient: this.dependencies.chatModelClient, runtimeConfig: this.runtimeConfig, now: this.dependencies.now })
  }

  async listChatSessions(options: { limit?: number; offset?: number } = {}) {
    return paginate(await listChatSessions(this.outputRoot), options)
  }

  async getChat(sessionId: string) {
    return getChatSession(sessionId, this.outputRoot)
  }

  async sendChatMessage(sessionId: string, text: string, model?: string) {
    if (!text.trim()) throw invalidInput("Chat message text must not be empty.")
    const calendar = await this.calendar()
    return appendContentChatMessage(sessionId, text, { model: model ?? this.runtimeConfig.openAiModel }, {
      calendar,
      modelClient: this.dependencies.chatModelClient,
      runtimeConfig: this.runtimeConfig,
      now: this.dependencies.now
    })
  }

  async requestChatRevision(sessionId: string, instruction?: string, model?: string) {
    const calendar = await this.calendar()
    return requestChatRevisionForApp(sessionId, {
      instruction,
      model: model ?? this.runtimeConfig.openAiModel
    }, {
      calendar,
      modelClient: this.dependencies.chatModelClient,
      runtimeConfig: this.runtimeConfig,
      now: this.dependencies.now
    })
  }

  async applyChatRevision(sessionId: string) {
    const calendar = await this.calendar()
    const updated = await applyChatRevision(sessionId, {
      calendar,
      modelClient: this.dependencies.chatModelClient,
      runtimeConfig: this.runtimeConfig,
      now: this.dependencies.now
    })
    const session = await loadContentChatSession(sessionId, this.outputRoot)
    return { session: updated, sourceJson: session.sourceJson }
  }

  // ---------------------------------------------------------------------------
  // Images, audio, rendering
  // ---------------------------------------------------------------------------

  async generateImagesPost(postId: string, options: { dryRun?: boolean; force?: boolean; model?: string; seed?: number } = {}) {
    const calendar = await this.calendar()
    const post = getPostById(calendar, postId)
    if (!options.dryRun) {
      const paths = getContentOutputPaths(this.outputRoot, post)
      const content = await readContentPackage(paths.contentPath)
      if (content.status !== "freigegeben") assertContentApprovedForMedia(content)
    }
    return generateImagesForPost(calendar, postId, {
      dryRun: options.dryRun ?? false,
      force: options.force ?? false,
      model: options.model ?? this.runtimeConfig.fluxModel,
      outputRoot: this.outputRoot,
      seed: options.seed
    }, { imageClient: this.dependencies.imageClient, now: this.dependencies.now })
  }

  async generateImagesWeek(date: string, options: { dryRun?: boolean; force?: boolean; model?: string; seed?: number } = {}) {
    const calendar = await this.calendar()
    return generateImagesForWeek(calendar, date, {
      dryRun: options.dryRun ?? false,
      force: options.force ?? false,
      model: options.model ?? this.runtimeConfig.fluxModel,
      outputRoot: this.outputRoot,
      seed: options.seed
    }, { imageClient: this.dependencies.imageClient, now: this.dependencies.now })
  }

  async generateReelImagesPost(postId: string, options: { dryRun?: boolean; force?: boolean; model?: string; seed?: number } = {}) {
    const calendar = await this.calendar()
    return generateReelImagesForPost(calendar, postId, {
      dryRun: options.dryRun ?? false,
      force: options.force ?? false,
      model: options.model ?? this.runtimeConfig.fluxModel,
      outputRoot: this.outputRoot,
      seed: options.seed
    }, { imageClient: this.dependencies.imageClient, now: this.dependencies.now })
  }

  async generateReelImagesWeek(date: string, options: { dryRun?: boolean; force?: boolean; model?: string; seed?: number } = {}) {
    const calendar = await this.calendar()
    return generateReelImagesForWeek(calendar, date, {
      dryRun: options.dryRun ?? false,
      force: options.force ?? false,
      model: options.model ?? this.runtimeConfig.fluxModel,
      outputRoot: this.outputRoot,
      seed: options.seed
    }, { imageClient: this.dependencies.imageClient, now: this.dependencies.now })
  }

  async renderPost(postId: string, options: { force?: boolean } = {}) {
    const calendar = await this.calendar()
    return renderPostById(calendar, postId, { force: options.force ?? false, outputRoot: this.outputRoot }, { pageRenderClient: this.dependencies.pageRenderClient })
  }

  async renderWeek(date: string, options: { force?: boolean } = {}) {
    const calendar = await this.calendar()
    return renderWeekByDate(calendar, date, { force: options.force ?? false, outputRoot: this.outputRoot }, { pageRenderClient: this.dependencies.pageRenderClient })
  }

  async renderReel(postId: string, options: { force?: boolean } = {}) {
    const calendar = await this.calendar()
    return renderReelById(calendar, postId, {
      ffmpegBinary: this.runtimeConfig.ffmpegBinary,
      force: options.force ?? false,
      outputRoot: this.outputRoot,
      subtitleFontName: this.runtimeConfig.reelSubtitleFontName,
      subtitleFontsDir: this.runtimeConfig.reelSubtitleFontsDir || undefined
    })
  }

  async renderReelWeek(date: string, options: { force?: boolean } = {}) {
    const calendar = await this.calendar()
    return renderReelsForWeek(calendar, date, {
      ffmpegBinary: this.runtimeConfig.ffmpegBinary,
      force: options.force ?? false,
      outputRoot: this.outputRoot,
      subtitleFontName: this.runtimeConfig.reelSubtitleFontName,
      subtitleFontsDir: this.runtimeConfig.reelSubtitleFontsDir || undefined
    })
  }

  // ---------------------------------------------------------------------------
  // Publishing
  // ---------------------------------------------------------------------------

  async listChannels() {
    const platforms = resolvePublicationPlatforms(this.runtimeConfig.publicationPlatforms)
    const allPlatforms: PublicationPlatform[] = ["facebook", "instagram", "mastodon", "threads", "bluesky", "linkedin", "blog"]
    let blogConfig: ReturnType<typeof loadBlogConfig> = null
    try { blogConfig = loadBlogConfig() } catch { blogConfig = null }
    void platforms
    return allPlatforms.map((platform) => {
      const adapter = this.adapters.get(platform)
      const available = Boolean(adapter)
      const defaultTime = process.env[`PUBLICATION_DEFAULT_TIME_${platform.toUpperCase()}`]?.trim() ||
        (platform === "blog" ? this.runtimeConfig.publicationDefaultTime : this.runtimeConfig.publicationDefaultTime)
      return {
        platform,
        configured: available,
        availability: platform === "facebook" && !available ? "manual-only" : available ? "available" : "unavailable",
        formats: platform === "instagram" ? ["default", "story"] : platform === "blog" ? ["default"] : ["default"],
        defaultTime,
        timezone: this.runtimeConfig.publicationTimezone,
        restrictions: platformRestrictions[platform],
        ...(platform === "blog" && blogConfig
          ? {
              blog: {
                profile: blogConfig.profile,
                baseUrl: blogConfig.baseUrl,
                branchConfigured: true,
                triggerMode: blogConfig.triggerMode,
                verifyMode: blogConfig.verifyMode
              }
            }
          : {})
      }
    })
  }

  async listJobs(options: { status?: string; postId?: string; includeArchived?: boolean; limit?: number; offset?: number } = {}) {
    const active = await this.jobs.list()
    let jobs: PublicationJob[] = active
    if (options.includeArchived) {
      jobs = [...active, ...(await findArchivedJobs(this.outputRoot))]
    }
    if (options.postId) jobs = jobs.filter((job) => job.postId === options.postId)
    if (options.status) jobs = jobs.filter((job) => job.status === options.status)
    jobs = jobs.sort((left, right) =>
      (left.scheduledAt ?? left.createdAt).localeCompare(right.scheduledAt ?? right.createdAt) || left.id.localeCompare(right.id)
    )
    return paginate(jobs.map((job) => sanitizeJob(job, this.outputRoot)), options)
  }

  async getJob(jobId: string) {
    const active = await this.jobs.get(jobId)
    const job = active ?? (await findArchivedJobs(this.outputRoot)).find((item) => item.id === jobId)
    if (!job) throw notFound(`Publication job "${jobId}" not found.`)
    return sanitizeJob(job, this.outputRoot)
  }

  async previewPublication(postId: string, platform: PublicationPlatform, format = "default") {
    const calendar = await this.calendar()
    const post = getPostById(calendar, postId)
    const paths = getContentOutputPaths(this.outputRoot, post)
    const content = await readContentPackage(paths.contentPath)
    const fingerprint = await this.fingerprint(content, paths.baseDir)
    const text = platform === "blog"
      ? (content.blog?.excerpt || content.blog?.title || content.editorial_core.title)
      : platform === "facebook" ? content.platforms.facebook.text
        : platform === "instagram" ? content.platforms.instagram.caption
          : platform === "mastodon" ? content.platforms.mastodon.text
            : platform === "bluesky" ? (content.platforms.bluesky?.text ?? "")
              : platform === "threads" ? (content.platforms.bluesky?.text ?? "")
                : platform === "linkedin" ? content.platforms.instagram.caption
                  : ""
    const assets = platform === "blog"
      ? (content.blog?.media ?? []).map((media) => media.path)
      : content.metadata.assets
    let blogPreview: unknown
    if (platform === "blog" && content.blog) {
      try {
        const config = loadBlogConfig()
        if (!config) {
          blogPreview = { error: "BLOG_ENABLED is false or not configured." }
        } else {
          const mapping = await mapBlogArticle(content, config, paths.baseDir, { allowUnapproved: true })
          blogPreview = {
            articlePath: mapping.articlePath,
            assetPaths: mapping.assetPaths,
            permalink: mapping.permalink,
            revision: mapping.revision,
            frontmatter: mapping.frontmatter,
            files: mapping.files.map((file) => ({
              path: file.path,
              role: file.role,
              bytes: file.content.byteLength,
              preview: file.role === "article" ? file.content.toString("utf8").slice(0, 5000) : undefined
            }))
          }
        }
      } catch (error) {
        blogPreview = { error: error instanceof Error ? error.message : "Blog preview failed." }
      }
    }
    return {
      dryRun: true,
      postId,
      platform,
      format,
      contentRevision: fingerprint.contentRevision,
      filesDigest: fingerprint.filesDigest,
      status: content.status,
      publicationApproved: await isPublicationApproved(paths.publicationApprovalPath, fingerprint),
      text,
      assets: assets.map((assetPath) => ({
        path: assetPath,
        href: `/files/${encodeURIComponent(post.datum)}/${encodeURIComponent(post.id)}/${assetPath.split("/").map(encodeURIComponent).join("/")}`
      })),
      restrictions: platformRestrictions[platform],
      ...(blogPreview ? { blog: blogPreview } : {})
    }
  }

  async schedulePublication(input: { postId: string; platform: PublicationPlatform; at: string; format?: string; timezone?: string; allowUpdate?: boolean; dependsOnBlogDeployment?: boolean }) {
    const calendar = await this.calendar()
    const at = input.at.toLowerCase() === "now" ? this.now().toISOString() : input.at
    if (Number.isNaN(Date.parse(at))) throw invalidInput("at must be an ISO timestamp with timezone or 'now'.")
    const job = await this.publishing.schedulePost(
      calendar,
      input.postId,
      input.platform,
      at,
      input.format ?? "default",
      input.timezone ?? this.runtimeConfig.publicationTimezone,
      { allowUpdate: input.allowUpdate ?? false, dependsOnBlogDeployment: input.dependsOnBlogDeployment ?? false }
    )
    return sanitizeJob(job, this.outputRoot)
  }

  async rescheduleJob(jobId: string, at: string) {
    if (Number.isNaN(Date.parse(at))) throw invalidInput("scheduledAt must be an ISO timestamp.")
    return sanitizeJob(await this.jobs.reschedule(jobId, at), this.outputRoot)
  }

  async cancelJob(jobId: string, confirm: boolean) {
    if (!confirm) throw invalidInput("Cancelling/removing a publication job requires confirm=true.")
    const job = await this.jobs.get(jobId)
    if (!job) throw notFound(`Publication job "${jobId}" not found.`)
    if (["processing", "pushing", "build_pending", "published"].includes(job.status)) {
      throw conflict(`Job in status "${job.status}" cannot be removed.`)
    }
    await this.jobs.remove(jobId)
    return { jobId, removed: true }
  }

  async duplicateJob(jobId: string) {
    return sanitizeJob(await this.jobs.duplicate(jobId), this.outputRoot)
  }

  async retryJob(jobId: string) {
    return sanitizeJob(await this.publishing.retry(jobId), this.outputRoot)
  }

  async publishNow(postId: string, platform: PublicationPlatform, confirm: boolean) {
    if (!confirm) throw invalidInput("Immediate publication requires confirm=true and publication authority.")
    const job = await this.publishing.publishNow(postId, platform)
    if (job.status === "failed" || job.status === "build_failed") {
      throw preconditionFailed(job.lastError ?? `${platform}: publication failed.`, sanitizeJob(job, this.outputRoot))
    }
    return sanitizeJob(job, this.outputRoot)
  }

  async runDueJobs(options: { now?: string; notifyWebhook?: boolean } = {}) {
    const now = options.now ? new Date(options.now) : this.now()
    if (Number.isNaN(now.getTime())) throw invalidInput("now must be an ISO timestamp.")
    const jobs = await this.publishing.runDue(now)
    const published = jobs.filter((job) => job.status === "published" && job.platform !== "blog")
    if ((options.notifyWebhook ?? true) && this.runtimeConfig.webhookUrl && published.length > 0) {
      await notifyPublicationWebhook(this.runtimeConfig.webhookUrl, this.runtimeConfig.webhookSecret ?? "", published)
    }
    return jobs.map((job) => sanitizeJob(job, this.outputRoot))
  }

  async markPublishedManual(jobId: string, reason: string) {
    return sanitizeJob(await this.publishing.markPublishedManually(jobId, reason, this.now()), this.outputRoot)
  }

  async reconcileDeployments() {
    const jobs = await this.publishing.reconcileDeployments(this.now())
    return jobs.map((job) => sanitizeJob(job, this.outputRoot))
  }

  async getDeploymentStatus(jobId: string) {
    const job = await this.getJob(jobId)
    return {
      jobId,
      platform: job.platform,
      status: job.status,
      phase: job.phase ?? null,
      commitSha: job.commitSha ?? null,
      permalink: job.permalink ?? null,
      deployment: job.deployment ?? null,
      lastError: job.lastError,
      retryHistory: job.retryHistory
    }
  }

  async retryDeployment(jobId: string) {
    return sanitizeJob(await this.publishing.retry(jobId), this.outputRoot)
  }

  async shortenSocialText() {
    return shortenScheduledSocialText(this.outputRoot)
  }

  async getPublishedFeed() {
    const calendar = await this.calendar()
    return buildPublishedFeed(calendar, this.outputRoot, this.runtimeConfig.publicBaseUrl ?? "")
  }

  async reloadContent() {
    await this.calendar()
  }

  // Used by tests and workers to expose expected service boundaries.
  get reviewServiceDependencies() {
    return this.dependencies
  }
}

function nextPostId(calendar: Calendar): string {
  const maxId = calendar.wochen.flatMap((week) => week.beitraege).reduce((max, post) => {
    const match = post.id.match(/^post-(\d+)$/)
    return match ? Math.max(max, Number(match[1])) : max
  }, 0)
  return `post-${String(maxId + 1).padStart(4, "0")}`
}

function germanWeekday(date: string): string {
  return new Intl.DateTimeFormat("de-DE", { weekday: "long", timeZone: "UTC" })
    .format(new Date(`${date}T00:00:00Z`))
}

function buildIdeaPostRecord(id: string, input: {
  date: string
  rubric: string
  title: string
  blog?: boolean
  social?: boolean
  blogExcerpt?: string
  author?: string
  slug?: string
  publicationTime?: string
  concreteIdea?: string
}) {
  const blogEnabled = input.blog === true
  const socialEnabled = input.social ?? !blogEnabled
  const publicationTime = input.publicationTime ?? ""
  return {
    id,
    datum: input.date,
    wochentag: germanWeekday(input.date),
    rubrik: input.rubric,
    saeule: blogEnabled ? "Blog" : "Redaktion",
    ziel: input.blogExcerpt?.trim() || input.title,
    vorproduktion: "redaktionell",
    plattformen_und_formate: {
      facebook: socialEnabled ? ["feed"] : ["blog-only"],
      instagram: socialEnabled ? ["feed"] : ["blog-only"],
      mastodon: socialEnabled ? ["post"] : ["blog-only"],
      ...(blogEnabled ? { blog: ["article"] } : {})
    },
    struktur: ["Grundidee"],
    ki_hilfe: ["Keine"],
    status: "Idee",
    thema: input.title,
    konkrete_idee: input.concreteIdea?.trim() || input.blogExcerpt?.trim() || input.title,
    veroeffentlichungszeit: publicationTime,
    redaktionsfelder: {
      arbeitstitel: input.title,
      facebook_text: "",
      instagram_caption: "",
      mastodon_text: "",
      bluesky_text: "",
      story_ablauf: [],
      reel_skript: "",
      bildidee: "",
      ki_bildprompt: "",
      alt_text: "",
      hashtags: [],
      veroeffentlichungszeit: publicationTime,
      asset_pfade: [],
      notizen: ""
    },
    ...(blogEnabled ? {
      blog: {
        enabled: true,
        title: input.title,
        slug: input.slug ?? slugifyTitle(input.title),
        excerpt: input.blogExcerpt ?? "",
        body: "",
        author: input.author ?? "",
        categories: [],
        tags: []
      }
    } : {}),
    channels: { social: socialEnabled, blog: blogEnabled }
  }
}

function allowedTransitionsFor(status: string): string[] {
  switch (status) {
    case "Idee": return ["in Arbeit", "verworfen"]
    case "in Arbeit": return ["zur Prüfung", "verworfen"]
    case "zur Prüfung": return ["in Arbeit", "verworfen"]
    case "freigegeben": return ["in Arbeit", "verworfen"]
    case "terminiert": return ["in Arbeit", "verworfen"]
    case "verworfen": return ["in Arbeit"]
    default: return []
  }
}

function assertContentApprovedForMedia(content: ContentPackage): void {
  if (content.status !== "freigegeben") {
    throw approvalRequired("Content must be approved before generating external image assets.")
  }
}

function decodeBase64Input(value: string, maxBytes: number): Buffer {
  const normalized = value.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "")
  if (!/^[A-Za-z0-9+/=_-]+$/.test(normalized)) throw invalidInput("Upload content must be base64 encoded.")
  const buffer = Buffer.from(normalized, normalized.includes("-") || normalized.includes("_") ? "base64url" : "base64")
  if (buffer.byteLength === 0) throw invalidInput("Upload content is empty.")
  if (buffer.byteLength > maxBytes) throw invalidInput(`Upload exceeds the maximum size of ${maxBytes} bytes.`)
  return buffer
}

function safeFileName(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\\/]/g, "_").replace(/[\u0000-\u001f]/g, "").slice(0, 180)
  return cleaned || `upload-${randomBytes(4).toString("hex")}`
}

function paginate<T>(items: T[], options: { limit?: number; offset?: number } = {}): Paginated<T> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
  const offset = Math.max(options.offset ?? 0, 0)
  return { items: items.slice(offset, offset + limit), total: items.length, limit, offset }
}

export function computeCalendarRevision(calendar: Calendar): string {
  return createHash("sha256").update(JSON.stringify(sortValue(calendar))).digest("hex")
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortValue(entry)])
    )
  }
  return value
}

async function readOptionalJson<T = unknown>(path: string): Promise<T | undefined> {
  if (!(await pathExists(path))) return undefined
  try { return await readJsonFile<T>(path) } catch { return undefined }
}

export interface PublicationJobView {
  id: string
  postId: string
  contentDate: string
  platform: PublicationPlatform
  format: string
  status: string
  phase: string | null
  scheduledAt: string | null
  timezone: string
  attemptCount: number
  remoteId: string | null
  remoteUrl: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
  text: string
  assets: string[]
  altTexts: string[]
  contentRevision: string | null
  commitSha: string | null
  permalink: string | null
  target: PublicationJob["target"] | null
  deployment: PublicationJob["deployment"] | null
  invalidatedReason: string | null
  retryHistory: PublicationJob["retryHistory"]
  responseMetadata: Record<string, unknown> | null
  publishedAt: string | null
  dependsOnBlogDeployment: boolean
}

function sanitizeJob(job: PublicationJob, outputRoot: string): PublicationJobView {
  return {
    id: job.id,
    postId: job.postId,
    contentDate: job.contentDate,
    platform: job.platform,
    format: job.format,
    status: job.status,
    phase: job.phase ?? null,
    scheduledAt: job.scheduledAt,
    timezone: job.timezone,
    attemptCount: job.attemptCount,
    remoteId: job.remoteId,
    remoteUrl: job.remoteUrl,
    lastError: job.lastError ? scrubLocalPaths(job.lastError, outputRoot) : null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    text: job.text,
    assets: job.assets,
    altTexts: job.altTexts,
    contentRevision: job.contentRevision ?? null,
    commitSha: job.commitSha ?? null,
    permalink: job.permalink ?? null,
    target: job.target ?? null,
    deployment: job.deployment ?? null,
    invalidatedReason: job.invalidatedReason ?? null,
    retryHistory: job.retryHistory,
    responseMetadata: job.responseMetadata,
    publishedAt: job.publishedAt ?? null,
    dependsOnBlogDeployment: Boolean(job.dependsOnBlogDeployment)
  }
}

function scrubLocalPaths(value: string, root: string): string {
  return value
    .replaceAll(resolve(root), "<content-root>")
    .replace(/(?:\/(?:home|Users|root|var|opt|srv|tmp|app|mnt)\/[^\s"'`]+)/g, "<local-path>")
}

async function findArchivedJobs(outputRoot: string): Promise<PublicationJob[]> {
  const jobs: PublicationJob[] = []
  async function walk(directory: string): Promise<void> {
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && entry.name === "published.json") {
        try {
          const value = await readJsonFile<unknown>(full)
          if (Array.isArray(value)) jobs.push(...(value as PublicationJob[]))
        } catch { /* ignore corrupt archive */ }
      }
    }
  }
  await walk(outputRoot)
  return jobs
}

const platformRestrictions: Record<PublicationPlatform, Record<string, unknown>> = {
  facebook: { maxTextLength: 1500, maxAssets: 1, manualFallback: true, formats: ["default"] },
  instagram: { maxTextLength: 2200, maxAssets: 10, formats: ["default", "story"] },
  mastodon: { maxTextLength: 500, maxAssets: 1, formats: ["default"] },
  threads: { maxTextLength: 300, maxAssets: 20, formats: ["default"], autoShortening: true },
  bluesky: { maxTextLength: 300, maxAssets: 4, formats: ["default"], autoShortening: true },
  linkedin: { maxTextLength: 3000, maxAssets: 20, formats: ["default"] },
  blog: { longForm: true, formats: ["default"], requiresApproval: true }
}

// Additional safe state-machine operations are defined as extensions to keep
// the main class readable while sharing the same locks and audit boundaries.
export interface TransitionStatusResult {
  postId: string
  previousStatus: string
  status: string
  contentRevision: string
}

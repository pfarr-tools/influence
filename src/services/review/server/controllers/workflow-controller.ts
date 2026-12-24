import type { IncomingMessage } from "node:http"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { CalendarPost } from "../../../../domain/calendar.js"

import {
  getPostById,
  getWeekForDate
} from "../../../calendar/calendar-service.js"
import {
  scaffoldPostById,
  scaffoldWeekByDate
} from "../../../content/content-scaffolder.js"
import {
  getContentOutputPaths,
  readContentPackage
} from "../../../content/content-storage.js"
import { generateContentForWeek } from "../../../content/content-generator.js"
import { markContentAsGenerated } from "../../../content/content-manual.js"
import { runQaForPost, runQaForWeek } from "../../../content/content-qa.js"
import {
  generateImagesForPost,
  generateImagesForWeek,
  generateReelImagesForPost,
  generateReelImagesForWeek
} from "../../../image/image-generator.js"
import {
  renderPostById,
  renderReelById,
  renderReelsForWeek,
  renderWeekByDate
} from "../../../render/index.js"
import {
  approveReviewPost,
  approveReviewPostForPublication,
  exportReviewPost,
  loadReviewPost,
  loadReviewWeek,
  rescheduleReviewPost,
  regenerateReviewPost,
  updateReviewPost
} from "../../review-service.js"
import {
  postEditRequestSchema,
  postScheduleRequestSchema,
  weekPostMoveRequestSchema
} from "../contracts/review-contracts.js"
import type { PostIdeaRequest } from "../contracts/review-contracts.js"
import { parseJsonBody } from "../request/parse-json-body.js"
import {
  buildPostDetailResponse,
  buildWeekOverviewResponse
} from "../view-models/review-view-models.js"
import type { ReviewServerDependencies } from "../routes/review-routes.js"
import {
  createConfiguredAdapters,
  PublishingService,
  type PublicationPlatform
} from "../../../publishing/index.js"
import { PublicationJobStore } from "../../../publishing/job-store.js"
import type { PublicationJob } from "../../../publishing/types.js"
import { publicationQueueScheduleRequestSchemaPublic } from "../contracts/review-contracts.js"

export async function getWeekOverview(
  weekDate: string,
  dependencies: ReviewServerDependencies,
  notices: Array<{ kind: "error" | "notice"; text: string }> = []
) {
  const overview = await loadReviewWeek(
    dependencies.calendar,
    weekDate,
    dependencies.runtimeConfig.outputDir
  )

  return buildWeekOverviewResponse(
    overview,
    notices,
    dependencies.runtimeConfig.publicationDefaultTime
  )
}

export async function getPublicationQueue(
  dependencies: ReviewServerDependencies,
  notice = ""
) {
  const jobs = await new PublicationJobStore(
    dependencies.runtimeConfig.outputDir
  ).list()
  return {
    jobs: await Promise.all(jobs
      .sort((left, right) =>
        (left.scheduledAt ?? "9999").localeCompare(right.scheduledAt ?? "9999") ||
        left.platform.localeCompare(right.platform) ||
        left.id.localeCompare(right.id)
      )
      .map((job) => buildPublicationQueueJob(job, dependencies))),
    ...(notice ? { notice } : {})
  }
}

export async function reschedulePublicationJob(
  jobId: string,
  request: IncomingMessage,
  dependencies: ReviewServerDependencies
) {
  const body = publicationQueueScheduleRequestSchemaPublic.parse(
    await parseJsonBody(request)
  )
  await new PublicationJobStore(dependencies.runtimeConfig.outputDir).reschedule(
    jobId,
    body.scheduledAt
  )
  return getPublicationQueue(dependencies, "Veröffentlichung umgeplant.")
}

export async function removePublicationJob(
  jobId: string,
  dependencies: ReviewServerDependencies
) {
  const store = new PublicationJobStore(dependencies.runtimeConfig.outputDir)
  const job = await store.get(jobId)
  if (!job) throw new Error(`Publication Job "${jobId}" nicht gefunden.`)
  if (job.status === "processing" || job.status === "published") {
    throw new Error("Dieser Job kann nicht aus der Warteschlange entfernt werden.")
  }
  await store.remove(jobId)
  return getPublicationQueue(dependencies, "Veröffentlichung aus der Warteschlange entfernt.")
}

export async function duplicatePublicationJob(
  jobId: string,
  dependencies: ReviewServerDependencies
) {
  await new PublicationJobStore(dependencies.runtimeConfig.outputDir).duplicate(jobId)
  return getPublicationQueue(dependencies, "Veröffentlichung dupliziert.")
}

export async function retryPublicationJob(
  jobId: string,
  dependencies: ReviewServerDependencies
) {
  const job = await new PublishingService(
    dependencies.runtimeConfig.outputDir,
    createConfiguredAdapters()
  ).retry(jobId)
  if (job.status === "failed") {
    return getPublicationQueue(dependencies, job.lastError ?? "Veröffentlichung fehlgeschlagen.")
  }
  return getPublicationQueue(dependencies, "Veröffentlichung erneut gestartet.")
}

async function buildPublicationQueueJob(
  job: PublicationJob,
  dependencies: ReviewServerDependencies
) {
  let postHref: string | null = null
  let postTheme = await getPublicationDescription(job, dependencies)
  try {
    const post = getPostById(dependencies.calendar, job.postId)
    postHref = `/posts/${encodeURIComponent(post.id)}`
    postTheme = describeCalendarPost(post.rubrik, post.thema, post.konkrete_idee)
  } catch {
    // Keep orphaned jobs visible so they can still be removed from the queue.
  }
  return {
    assets: job.assets.map((asset) => ({
      href: `/files/${encodeURIComponent(job.contentDate)}/${encodeURIComponent(job.postId)}/${asset
        .split("/")
        .map((part) => encodeURIComponent(part))
        .join("/")}`,
      label: asset.split("/").pop() ?? asset
    })),
    contentDate: job.contentDate,
    format: job.format,
    id: job.id,
    lastError: job.lastError,
    attemptCount: job.attemptCount,
    platform: job.platform,
    postHref,
    postId: job.postId,
    postTheme,
    scheduledAt: job.scheduledAt,
    status: job.status,
    text: job.text,
    timezone: job.timezone
  }
}

async function getPublicationDescription(
  job: PublicationJob,
  dependencies: ReviewServerDependencies
): Promise<string> {
  try {
    const content = await readContentPackage(
      getContentOutputPaths(dependencies.runtimeConfig.outputDir, {
        id: job.postId,
        datum: job.contentDate
      } as CalendarPost).contentPath
    )
    return describeCalendarPost(
      content.source.rubric,
      content.editorial_core.title,
      content.editorial_core.title
    )
  } catch {
    return job.postId
  }
}

function describeCalendarPost(
  rubric: string,
  theme: string,
  description: string
): string {
  if (rubric === "Tageslosungen") return "Tageslosung"
  if (rubric === "Kirchenjahr") {
    const value = description.trim() || theme.trim()
    return value && value !== "Kirchenjahr" ? `Kirchenjahr ${value}` : "Kirchenjahr"
  }
  return theme
}

export async function runWeekAction(
  weekDate: string,
  action: string,
  dependencies: ReviewServerDependencies,
  options: { force?: boolean } = {}
) {
  const force = options.force ?? false

  switch (action) {
    case "scaffold":
      await scaffoldWeekByDate(
        dependencies.calendar,
        weekDate,
        dependencies.runtimeConfig.outputDir
      )
      return getWeekOverview(weekDate, dependencies, [
        { kind: "notice", text: "Wochengerüste erstellt." }
      ])
    case "generate":
      await generateContentForWeek(
        dependencies.calendar,
        weekDate,
        {
          dryRun: false,
          force,
          language: "de",
          model: dependencies.runtimeConfig.openAiModel,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        dependencies
      )
      return getWeekOverview(weekDate, dependencies, [
        { kind: "notice", text: "Wocheninhalte generiert." }
      ])
    case "qa":
      await runQaForWeek(
        dependencies.calendar,
        weekDate,
        dependencies.runtimeConfig.outputDir
      )
      return getWeekOverview(weekDate, dependencies, [
        { kind: "notice", text: "Wochen-QA ausgeführt." }
      ])
    case "images":
      await generateImagesForWeek(
        dependencies.calendar,
        weekDate,
        {
          dryRun: false,
          force,
          model: dependencies.runtimeConfig.fluxModel,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        {
          imageClient: dependencies.imageClient
        }
      )
      return getWeekOverview(weekDate, dependencies, [
        { kind: "notice", text: "Wochenbilder erzeugt." }
      ])
    case "images-reel":
      await generateReelImagesForWeek(
        dependencies.calendar,
        weekDate,
        {
          dryRun: false,
          force,
          model: dependencies.runtimeConfig.fluxModel,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        {
          imageClient: dependencies.imageClient
        }
      )
      return getWeekOverview(weekDate, dependencies, [
        { kind: "notice", text: "Wochen-Reelbilder erzeugt." }
      ])
    case "render":
      await renderWeekByDate(
        dependencies.calendar,
        weekDate,
        {
          force,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        {
          pageRenderClient: dependencies.pageRenderClient
        }
      )
      return getWeekOverview(weekDate, dependencies, [
        { kind: "notice", text: "Wochenvorschauen gerendert." }
      ])
    case "render-reel":
      await renderReelsForWeek(dependencies.calendar, weekDate, {
        force,
        outputRoot: dependencies.runtimeConfig.outputDir,
        subtitleFontName: dependencies.runtimeConfig.reelSubtitleFontName,
        subtitleFontsDir:
          dependencies.runtimeConfig.reelSubtitleFontsDir || undefined
      })
      return getWeekOverview(weekDate, dependencies, [
        { kind: "notice", text: "Wochen-Reels gerendert." }
      ])
    default:
      throw new Error("Nicht unterstützte Wochenaktion.")
  }
}

export async function createReviewPostIdea(
  weekDate: string,
  input: PostIdeaRequest,
  dependencies: ReviewServerDependencies
) {
  const week = getWeekForDate(dependencies.calendar, weekDate)
  if (input.date < week.zeitraum.von || input.date > week.zeitraum.bis)
    throw new Error("Das Datum liegt nicht in der ausgewählten Woche.")
  const sequence =
    dependencies.calendar.wochen.flatMap((entry) => entry.beitraege).length + 1
  const id = `post-${String(sequence).padStart(4, "0")}`
  const post = {
    id,
    datum: input.date,
    wochentag: new Intl.DateTimeFormat("de-DE", {
      weekday: "long",
      timeZone: "UTC"
    }).format(new Date(`${input.date}T00:00:00Z`)),
    rubrik: input.rubric,
    saeule: "Redaktion",
    ziel: input.title,
    vorproduktion: "redaktionell",
    plattformen_und_formate: {
      facebook: ["feed"],
      instagram: ["feed"],
      mastodon: ["post"]
    },
    struktur: ["Grundidee"],
    ki_hilfe: ["Keine"],
    status: "Idee",
    thema: input.title,
    konkrete_idee: input.title,
    veroeffentlichungszeit: "",
    redaktionsfelder: {
      arbeitstitel: input.title,
      facebook_text: "",
      instagram_caption: "",
      mastodon_text: "",
      story_ablauf: [""],
      reel_skript: "",
      bildidee: "",
      ki_bildprompt: "",
      alt_text: "",
      hashtags: [],
      veroeffentlichungszeit: "",
      asset_pfade: [],
      notizen: ""
    }
  }
  week.beitraege.push(post as never)
  await writeFile(
    dependencies.runtimeConfig.calendarPath,
    `${JSON.stringify(dependencies.calendar, null, 2)}\n`,
    "utf8"
  )
  await scaffoldPostById(
    dependencies.calendar,
    id,
    dependencies.runtimeConfig.outputDir
  )
  return getWeekOverview(weekDate, dependencies, [
    { kind: "notice", text: "Neue Beitragsidee angelegt." }
  ])
}

export async function moveWeekPost(
  weekDate: string,
  postId: string,
  request: IncomingMessage,
  dependencies: ReviewServerDependencies
) {
  const body = weekPostMoveRequestSchema.parse(await parseJsonBody(request))
  const week = getWeekForDate(dependencies.calendar, weekDate)

  if (body.date < week.zeitraum.von || body.date > week.zeitraum.bis) {
    throw new Error(
      "Beiträge können in der Wochenansicht nur innerhalb der ausgewählten Woche verschoben werden."
    )
  }

  await rescheduleReviewPost(
    dependencies.calendar,
    postId,
    dependencies.runtimeConfig.outputDir,
    dependencies.runtimeConfig.calendarPath,
    body
  )

  return getWeekOverview(weekDate, dependencies, [
    { kind: "notice", text: "Beitrag innerhalb der Woche verschoben." }
  ])
}

export async function getPostDetail(
  postId: string,
  dependencies: ReviewServerDependencies,
  notices: Array<{ kind: "error" | "notice"; text: string }> = []
) {
  const detail = await loadReviewPost(
    dependencies.calendar,
    postId,
    dependencies.runtimeConfig.outputDir
  )
  const week = getWeekForDate(dependencies.calendar, detail.post.datum)

  const postIndex = week.beitraege.findIndex((entry) => entry.id === postId)
  return buildPostDetailResponse(detail, week.zeitraum.von, notices, {
    publicBaseUrl: dependencies.runtimeConfig.publicBaseUrl,
    defaultPublicationTime: dependencies.runtimeConfig.publicationDefaultTime,
    imageCredits: process.env.IMAGE_CREDITS ?? "",
    nextPostId: week.beitraege[postIndex + 1]?.id,
    previousPostId: week.beitraege[postIndex - 1]?.id
  })
}

export async function runPostAction(
  postId: string,
  action: string,
  request: IncomingMessage,
  dependencies: ReviewServerDependencies,
  options: { force?: boolean } = {}
) {
  const force = options.force ?? false

  switch (action) {
    case "scaffold":
      await scaffoldPostById(
        dependencies.calendar,
        postId,
        dependencies.runtimeConfig.outputDir
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Beitragsgerüst erstellt." }
      ])
    case "generate":
      await regenerateReviewPost(
        dependencies.calendar,
        postId,
        {
          dryRun: false,
          force,
          language: "de",
          model: dependencies.runtimeConfig.openAiModel,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        dependencies
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Inhalt generiert." }
      ])
    case "mark-generated":
      await markContentAsGenerated(
        dependencies.calendar,
        postId,
        dependencies.runtimeConfig.outputDir
      )
      return getPostDetail(postId, dependencies, [
        {
          kind: "notice",
          text: "Manuell verfasster Inhalt als generiert markiert."
        }
      ])
    case "edit": {
      const body = postEditRequestSchema.parse(await parseJsonBody(request))
      const post = getPostById(dependencies.calendar, postId)
      await updateReviewPost(
        dependencies.calendar,
        postId,
        dependencies.runtimeConfig.outputDir,
        body
      )
      post.veroeffentlichungszeit = body.publicationTime
      await writeFile(
        dependencies.runtimeConfig.calendarPath,
        `${JSON.stringify(dependencies.calendar, null, 2)}\n`,
        "utf8"
      )
      return getPostDetail(postId, dependencies, [
        {
          kind: "notice",
          text: "Inhalt gespeichert. Die QA-Freigabe wurde zurückgesetzt."
        }
      ])
    }
    case "qa":
      await runQaForPost(
        dependencies.calendar,
        postId,
        dependencies.runtimeConfig.outputDir
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "QA ausgeführt." }
      ])
    case "images":
      await generateImagesForPost(
        dependencies.calendar,
        postId,
        {
          dryRun: false,
          force,
          model: dependencies.runtimeConfig.fluxModel,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        {
          imageClient: dependencies.imageClient
        }
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Bilder erzeugt." }
      ])
    case "images-reel":
      await generateReelImagesForPost(
        dependencies.calendar,
        postId,
        {
          dryRun: false,
          force,
          model: dependencies.runtimeConfig.fluxModel,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        {
          imageClient: dependencies.imageClient
        }
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Reelbilder erzeugt." }
      ])
    case "render":
      await renderPostById(
        dependencies.calendar,
        postId,
        {
          force,
          outputRoot: dependencies.runtimeConfig.outputDir
        },
        {
          pageRenderClient: dependencies.pageRenderClient
        }
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Social-Bilder gerendert." }
      ])
    case "render-reel":
      await renderReelById(dependencies.calendar, postId, {
        ffmpegBinary: dependencies.runtimeConfig.ffmpegBinary,
        force,
        outputRoot: dependencies.runtimeConfig.outputDir,
        subtitleFontName: dependencies.runtimeConfig.reelSubtitleFontName,
        subtitleFontsDir:
          dependencies.runtimeConfig.reelSubtitleFontsDir || undefined
      })
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Reel gerendert." }
      ])
    case "approve":
      await approveReviewPost(
        dependencies.calendar,
        postId,
        dependencies.runtimeConfig.outputDir,
        { force }
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Beitrag freigegeben." }
      ])
    case "approve-publication":
      await approveReviewPostForPublication(
        dependencies.calendar,
        postId,
        dependencies.runtimeConfig.outputDir,
        dependencies.runtimeConfig,
        { force }
      )
      return getPostDetail(postId, dependencies, [
        { kind: "notice", text: "Veröffentlichung freigegeben und geplant." }
      ])
    default:
      throw new Error("Nicht unterstützte Beitragsaktion.")
  }
}

export async function reschedulePost(
  postId: string,
  request: IncomingMessage,
  dependencies: ReviewServerDependencies
) {
  const body = postScheduleRequestSchema.parse(await parseJsonBody(request))

  await rescheduleReviewPost(
    dependencies.calendar,
    postId,
    dependencies.runtimeConfig.outputDir,
    dependencies.runtimeConfig.calendarPath,
    body
  )

  return getPostDetail(postId, dependencies, [
    { kind: "notice", text: "Termin aktualisiert." }
  ])
}

export async function downloadPostExport(
  postId: string,
  dependencies: ReviewServerDependencies
) {
  return exportReviewPost(
    dependencies.calendar,
    postId,
    dependencies.runtimeConfig.outputDir
  )
}

/** Executes one existing automatic publication job immediately from the review UI. */
export async function publishPostNow(
  postId: string,
  platform: PublicationPlatform,
  dependencies: ReviewServerDependencies
) {
  const job = await new PublishingService(
    dependencies.runtimeConfig.outputDir,
    createConfiguredAdapters()
  ).publishNow(postId, platform)
  if (job.status !== "published") {
    throw new Error(
      job.lastError ?? `${platform}: Veröffentlichung fehlgeschlagen.`
    )
  }
  return getPostDetail(postId, dependencies, [
    { kind: "notice", text: `${platform} wurde veröffentlicht.` }
  ])
}

/** Cancels one scheduled automatic publication from the review UI. */
export async function cancelScheduledPublication(
  postId: string,
  platform: PublicationPlatform,
  format: string,
  dependencies: ReviewServerDependencies
) {
  await new PublishingService(
    dependencies.runtimeConfig.outputDir,
    createConfiguredAdapters()
  ).cancelScheduled(postId, platform, format)
  return getPostDetail(postId, dependencies, [
    { kind: "notice", text: `${platform} wurde aus der Planung entfernt.` }
  ])
}

export async function deleteReviewPost(
  postId: string,
  dependencies: ReviewServerDependencies
) {
  const post = getPostById(dependencies.calendar, postId)
  const week = getWeekForDate(dependencies.calendar, post.datum)
  if (week.beitraege.length <= 1)
    throw new Error(
      "Der letzte Beitrag einer Woche kann nicht gelöscht werden."
    )
  week.beitraege = week.beitraege.filter((entry) => entry.id !== postId)
  await writeFile(
    dependencies.runtimeConfig.calendarPath,
    `${JSON.stringify(dependencies.calendar, null, 2)}\n`,
    "utf8"
  )
  await rm(join(dependencies.runtimeConfig.outputDir, post.datum, post.id), {
    force: true,
    recursive: true
  })
  return { notice: "Beitrag gelöscht." }
}

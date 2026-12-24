import type { Calendar, CalendarPost } from "../../domain/calendar.js"
import type { ContentPackage } from "../../domain/content.js"
import { getPostById, getWeekForDate } from "../calendar/calendar-service.js"
import {
  getContentOutputPaths,
  readContentPackage,
  writeJsonFile
} from "./content-storage.js"
import { computeContentFingerprint } from "./revision.js"
import { isValidBlogSlug } from "./slug.js"

const citationPattern =
  /\b(?:[1-5](?:\.\s*|\s+))?(?:Mo(?:se)?|Ex(?:odus)?|Lev(?:itikus)?|Num(?:eri)?|Dtn|Deuteronomium|Jos(?:ua)?|Ri(?:chter)?|Rut|Sam(?:uel)?|Kön(?:ige)?|Chr(?:onik)?|Esra|Neh(?:emia)?|Est(?:er)?|Hi(?:ob)?|Ps(?:alm(?:en)?)?|Spr(?:üche)?|Pred(?:iger)?|Hld|Jes(?:aja)?|Jer(?:emia)?|Klgl|Ez(?:echiel)?|Dan(?:iel)?|Hos(?:ea)?|Joel|Am(?:os)?|Obd(?:ja)?|Jona|Mi(?:cha)?|Nah(?:um)?|Hab(?:akuk)?|Zef(?:anja)?|Hag(?:gai)?|Sach(?:arja)?|Mal(?:echi)?|Mt(?:thäus)?|Mk(?:arkus)?|Lk(?:ukas)?|Joh(?:annes)?|Apg|Röm(?:er)?|Kor(?:inther)?|Gal(?:ater)?|Eph(?:eser)?|Phil(?:ipper)?|Kol(?:osser)?|Thess(?:alonicher)?|Tim(?:otheus)?|Tit(?:us)?|Phlm|Hebr(?:äer)?|Jak(?:obus)?|Petr(?:us)?|Jud(?:as)?|Offb)\s+\d{1,3}\s*[,.:]\s*\d{1,3}(?:\s*-\s*\d{1,3})?\b/i
const likelyTextInImagePattern =
  /\b(?:text im bild|text overlay|overlay text|headline im bild|schriftzug|schrift im bild|lettering|caption inside image)\b/i
const currentEventHintPattern =
  /\b(?:heute abend|heute um|morgen um|diesen sonntag um|um \d{1,2}:\d{2}|uhr|treffpunkt|live vor ort)\b/i
const lyricPattern =
  /["„‚][^"“”]{12,}["“”]|(?:^|\n)\s*[A-ZÄÖÜa-zäöü].+\n[A-ZÄÖÜa-zäöü].+\n[A-ZÄÖÜa-zäöü].+/m

const maxLengths = {
  facebookHeadline: 80,
  facebookText: 1500,
  instagramCaption: 2200,
  mastodonText: 500,
  blueskyText: 300,
  reelHook: 140,
  reelScript: 900,
  storySlide: 220
} as const

type QaCheckId =
  | "alt-text-present"
  | "flux-prompt-no-text"
  | "required-fields"
  | "platform-lengths"
  | "current-events"
  | "privacy"
  | "song-lyrics"
  | "scripture-citation"
  | "predigt-preview-input"
  | "blog-frontmatter"
  | "blog-media-accessibility"
  | "blog-links-sources"
  | "blog-privacy-rights"

type QaSeverity = "error" | "warning"
type QaStatus = "passed" | "failed" | "warning"

export interface QaFinding {
  check: QaCheckId
  message: string
  severity: QaSeverity
}

export interface QaCheckResult {
  check: QaCheckId
  findings: QaFinding[]
  status: QaStatus
}

export interface QaPostResult {
  checks: QaCheckResult[]
  contentPath: string
  errors: string[]
  postId: string
  readyForApproval: boolean
  statusAfterRun: ContentPackage["status"]
  statusBeforeRun: ContentPackage["status"]
  summaryPath: string
  warnings: string[]
}

export async function runQaForPost(
  calendar: Calendar,
  postId: string,
  outputRoot: string
): Promise<QaPostResult> {
  const post = getPostById(calendar, postId)
  return runQaForCalendarPost(post, outputRoot)
}

export async function runQaForWeek(
  calendar: Calendar,
  date: string,
  outputRoot: string
): Promise<QaPostResult[]> {
  const week = getWeekForDate(calendar, date)
  const results: QaPostResult[] = []

  for (const post of week.beitraege) {
    results.push(await runQaForCalendarPost(post, outputRoot))
  }

  return results
}

async function runQaForCalendarPost(
  post: CalendarPost,
  outputRoot: string
): Promise<QaPostResult> {
  const contentPaths = getContentOutputPaths(outputRoot, post)
  const content = await readContentPackage(contentPaths.contentPath)
  const checks = runChecks(post, content)
  const warnings = flattenFindings(checks, "warning")
  const errors = flattenFindings(checks, "error")
  const readyForApproval = errors.length === 0
  const statusBeforeRun = content.status
  const statusAfterRun = resolveStatusAfterQa(content.status, readyForApproval)
  const persistedContent: ContentPackage = {
    ...content,
    status: statusAfterRun,
    qa: {
      approved: false,
      warnings
    }
  }
  const summaryPath = `${contentPaths.baseDir}/qa-results.json`
  const fingerprint = await computeContentFingerprint(persistedContent, contentPaths.baseDir)

  await writeJsonFile(contentPaths.contentPath, persistedContent)
  await writeJsonFile(summaryPath, {
    checks: checks.map((check) => ({
      check: check.check,
      findings: check.findings,
      status: check.status
    })),
    content_path: contentPaths.contentPath,
    content_revision: fingerprint.contentRevision,
    errors,
    files_digest: fingerprint.filesDigest,
    post_id: post.id,
    ready_for_approval: readyForApproval,
    status_after_run: statusAfterRun,
    status_before_run: statusBeforeRun,
    warnings
  })

  return {
    checks,
    contentPath: contentPaths.contentPath,
    errors,
    postId: post.id,
    readyForApproval,
    statusAfterRun,
    statusBeforeRun,
    summaryPath,
    warnings
  }
}

function runChecks(post: CalendarPost, content: ContentPackage): QaCheckResult[] {
  const blogEnabled = isBlogEnabled(post, content)
  return [
    buildCheck("alt-text-present", checkAltText(content, post)),
    ...(isSocialEnabled(post, content)
      ? [
          buildCheck("flux-prompt-no-text", checkFluxPrompt(content)),
          buildCheck("platform-lengths", checkPlatformLengths(content)),
          buildCheck("current-events", checkCurrentEvents(post, content)),
          buildCheck("privacy", checkPrivacy(post)),
          buildCheck("song-lyrics", checkSongLyrics(post, content)),
          buildCheck("scripture-citation", checkScriptureCitation(post, content))
        ]
      : []),
    buildCheck("required-fields", checkRequiredFields(post, content)),
    buildCheck("predigt-preview-input", checkPredigtPreview(post, content)),
    ...(blogEnabled
      ? [
          buildCheck("blog-frontmatter", checkBlogFrontmatter(content)),
          buildCheck("blog-media-accessibility", checkBlogMedia(content)),
          buildCheck("blog-links-sources", checkBlogLinksAndSources(content)),
          buildCheck("blog-privacy-rights", checkBlogPrivacyRights(content))
        ]
      : [])
  ]
}

function isSocialEnabled(post: CalendarPost, content: ContentPackage): boolean {
  if (content.channels?.social !== undefined) return content.channels.social
  if (post.channels?.social !== undefined) return post.channels.social
  if ((content.channels?.blog === true || post.channels?.blog === true || content.blog !== undefined) && post.channels?.social === false) return false
  return true
}

function isBlogEnabled(post: CalendarPost, content: ContentPackage): boolean {
  return Boolean(content.blog || content.channels?.blog || post.channels?.blog || post.blog?.enabled)
}

function buildCheck(check: QaCheckId, findings: QaFinding[]): QaCheckResult {
  if (findings.some((finding) => finding.severity === "error")) {
    return { check, findings, status: "failed" }
  }

  if (findings.length > 0) {
    return { check, findings, status: "warning" }
  }

  return { check, findings, status: "passed" }
}

function checkAltText(content: ContentPackage, post?: CalendarPost): QaFinding[] {
  if (post && !isSocialEnabled(post, content)) {
    return []
  }
  if (content.visual.alt_text.trim().length > 0) {
    return []
  }

  return [
    {
      check: "alt-text-present",
      message: "Alt text is missing.",
      severity: "error"
    }
  ]
}

function checkFluxPrompt(content: ContentPackage): QaFinding[] {
  const prompt = content.visual.flux_prompt.trim()
  const lowered = prompt.toLowerCase()

  if (prompt.length === 0) {
    return [
      {
        check: "flux-prompt-no-text",
        message: "Flux prompt is missing or was removed because it requested text in the image.",
        severity: "error"
      }
    ]
  }

  if (!hasNoTextInstruction(lowered) && (
    likelyTextInImagePattern.test(prompt) ||
    (lowered.includes("typography") && !lowered.includes("no typography")) ||
    (lowered.includes("text") && !lowered.includes("without text")) ||
    (lowered.includes("letters") && !lowered.includes("without letters")) ||
    (lowered.includes("schrift") && !lowered.includes("ohne schrift"))
  )) {
    return [
      {
        check: "flux-prompt-no-text",
        message: "Flux prompt appears to ask for text inside the image.",
        severity: "error"
      }
    ]
  }

  return []
}

function hasNoTextInstruction(prompt: string): boolean {
  return /(?:no|without|do not add|do not include|ohne)\s+(?:any\s+)?(?:visible\s+)?(?:text|letters|words|typography|schrift|buchstaben)|text[- ]?free|textless|no\s+text\s+overlay/i.test(prompt)
}

function checkRequiredFields(
  post: CalendarPost,
  content: ContentPackage
): QaFinding[] {
  const findings: QaFinding[] = []
  const socialEnabled = isSocialEnabled(post, content)
  const requiredFields: Array<[string, string]> = socialEnabled
    ? [
        ["editorial_core.title", content.editorial_core.title],
        ["editorial_core.main_message", content.editorial_core.main_message],
        ["editorial_core.audience", content.editorial_core.audience],
        ["platforms.facebook.headline", content.platforms.facebook.headline],
        ["platforms.facebook.text", content.platforms.facebook.text],
        ["platforms.instagram.caption", content.platforms.instagram.caption],
        ["platforms.mastodon.text", content.platforms.mastodon.text],
        ["visual.concept", content.visual.concept],
        ["visual.flux_prompt", content.visual.flux_prompt],
        ["visual.alt_text", content.visual.alt_text]
      ]
    : [["editorial_core.title", content.editorial_core.title]]

  if (socialEnabled && post.plattformen_und_formate.instagram.some((format) => format.toLowerCase().includes("story"))) {
    requiredFields.push([
      "platforms.story.slides",
      content.platforms.story.slides.some((slide) => slide.text.trim().length > 0)
        ? "present"
        : ""
    ])
  }

  if (socialEnabled && post.plattformen_und_formate.instagram.some((format) => format.toLowerCase().includes("reel"))) {
    requiredFields.push(["platforms.reel.hook", content.platforms.reel.hook])
    requiredFields.push(["platforms.reel.script", content.platforms.reel.script])
  }

  if (socialEnabled && content.platforms.instagram.carousel.length > 0) {
    requiredFields.push([
      "platforms.instagram.carousel",
      content.platforms.instagram.carousel.some((card) => card.text.trim().length > 0)
        ? "present"
        : ""
    ])
  }

  for (const [field, value] of requiredFields) {
    if (value.trim().length === 0) {
      findings.push({
        check: "required-fields",
        message: `Required field "${field}" is empty.`,
        severity: "error"
      })
    }
  }

  return findings
}

function checkPlatformLengths(content: ContentPackage): QaFinding[] {
  const findings: QaFinding[] = []

  pushLengthWarning(
    findings,
    "facebook.text",
    content.platforms.facebook.text,
    maxLengths.facebookText
  )
  pushLengthWarning(
    findings,
    "facebook.headline",
    content.platforms.facebook.headline,
    maxLengths.facebookHeadline
  )
  pushLengthWarning(
    findings,
    "instagram.caption",
    content.platforms.instagram.caption,
    maxLengths.instagramCaption
  )
  pushLengthWarning(
    findings,
    "mastodon.text",
    content.platforms.mastodon.text,
    maxLengths.mastodonText
  )
  if (content.platforms.bluesky) {
    pushLengthWarning(
      findings,
      "bluesky.text",
      content.platforms.bluesky.text,
      maxLengths.blueskyText
    )
  }
  pushLengthWarning(findings, "reel.hook", content.platforms.reel.hook, maxLengths.reelHook)
  pushLengthWarning(
    findings,
    "reel.script",
    content.platforms.reel.script,
    maxLengths.reelScript
  )

  content.platforms.story.slides.forEach((slide, index) => {
    pushLengthWarning(
      findings,
      `story.slides[${index}]`,
      slide.text,
      maxLengths.storySlide
    )
  })

  return findings
}

function pushLengthWarning(
  findings: QaFinding[],
  field: string,
  text: string,
  maxLength: number
): void {
  const length = text.trim().length

  if (length <= maxLength || length === 0) {
    return
  }

  findings.push({
    check: "platform-lengths",
    message: `Field "${field}" is ${length} characters long and exceeds the plausibility limit of ${maxLength}.`,
    severity: "warning"
  })
}

function checkCurrentEvents(
  post: CalendarPost,
  content: ContentPackage
): QaFinding[] {
  if ((post.aktuelle_eingaben?.length ?? 0) === 0 && !content.needs_input) {
    return []
  }

  const textBundle = collectPublicText(content)
  const message = currentEventHintPattern.test(textBundle)
    ? "Current-event details appear in public copy and must be verified against the real input source."
    : "Current-event or local factual details are still required. Verify that no details were invented."

  return [
    {
      check: "current-events",
      message,
      severity: "warning"
    }
  ]
}

function checkPrivacy(post: CalendarPost): QaFinding[] {
  if (post.rubrik !== "Reli fragt" && post.rubrik !== "Gemeinde lebt") {
    return []
  }

  return [
    {
      check: "privacy",
      message: "Privacy review required for Reli/Gemeinde content: confirm anonymization, consent, and local factual accuracy.",
      severity: "warning"
    }
  ]
}

function checkSongLyrics(
  post: CalendarPost,
  content: ContentPackage
): QaFinding[] {
  if (post.rubrik !== "Gebet oder Lied") {
    return []
  }

  const findings: QaFinding[] = [
    {
      check: "song-lyrics",
      message: "Song lyric copyright must be checked manually before publication.",
      severity: "warning"
    }
  ]
  const publicText = collectPublicText(content)

  if (lyricPattern.test(publicText)) {
    findings.push({
      check: "song-lyrics",
      message: "Public copy may contain quoted or verse-like lyrics. Confirm that no protected full lyrics are published.",
      severity: "warning"
    })
  }

  return findings
}

function checkScriptureCitation(
  post: CalendarPost,
  content: ContentPackage
): QaFinding[] {
  if (!requiresScriptureCitation(post, content)) {
    return []
  }

  if (citationPattern.test(collectPublicText(content))) {
    return []
  }

  return [
    {
      check: "scripture-citation",
      message: "A biblical citation is required but was not found in the public platform copy.",
      severity: "error"
    }
  ]
}

function checkPredigtPreview(
  post: CalendarPost,
  content: ContentPackage
): QaFinding[] {
  if (post.rubrik !== "Predigt-Preview") {
    return []
  }

  if (!content.needs_input) {
    return []
  }

  return [
    {
      check: "predigt-preview-input",
      message: "Predigt-Preview still requires sermon input before approval.",
      severity: "error"
    }
  ]
}

function checkBlogFrontmatter(content: ContentPackage): QaFinding[] {
  const blog = content.blog
  if (!blog) {
    return [
      {
        check: "blog-frontmatter",
        message: "Blog channel is enabled but the article payload is missing.",
        severity: "error"
      }
    ]
  }
  const findings: QaFinding[] = []
  if (blog.title.trim().length === 0) findings.push({ check: "blog-frontmatter", message: "Blog title is missing.", severity: "error" })
  if (blog.slug.trim().length === 0 || !isValidBlogSlug(blog.slug)) {
    findings.push({ check: "blog-frontmatter", message: "Blog slug is missing or contains unsupported characters.", severity: "error" })
  }
  if (blog.body.trim().length === 0) findings.push({ check: "blog-frontmatter", message: "Blog Markdown body is missing.", severity: "error" })
  if (blog.excerpt.trim().length === 0) findings.push({ check: "blog-frontmatter", message: "Blog excerpt is empty.", severity: "warning" })
  if (blog.author.trim().length === 0) findings.push({ check: "blog-frontmatter", message: "Blog author is empty.", severity: "warning" })
  if (blog.seo?.meta_description && blog.seo.meta_description.length > 160) {
    findings.push({ check: "blog-frontmatter", message: "Blog SEO meta description exceeds 160 characters.", severity: "warning" })
  }
  if (blog.seo?.meta_title && blog.seo.meta_title.length > 70) {
    findings.push({ check: "blog-frontmatter", message: "Blog SEO meta title exceeds 70 characters.", severity: "warning" })
  }
  for (const [key, value] of Object.entries(blog.site_metadata ?? {})) {
    // eslint-disable-next-line no-control-regex
    if (typeof value === "string" && /[\u0000-\u001f]/.test(value)) {
      findings.push({ check: "blog-frontmatter", message: `Blog site metadata field "${key}" contains control characters.`, severity: "error" })
    }
  }
  if (blog.publication_date && blog.last_modified_date && blog.last_modified_date < blog.publication_date) {
    findings.push({ check: "blog-frontmatter", message: "Blog last_modified_date is before publication_date.", severity: "warning" })
  }
  return findings
}

function checkBlogMedia(content: ContentPackage): QaFinding[] {
  const blog = content.blog
  if (!blog) return []
  const findings: QaFinding[] = []
  for (const [index, media] of blog.media.entries()) {
    if (media.path.trim().length === 0 || media.path.includes("..") || media.path.startsWith("/") || !media.path.startsWith("assets/")) {
      findings.push({ check: "blog-media-accessibility", message: `Blog media[${index}] path must be a safe package-relative assets/ path.`, severity: "error" })
    }
    if (media.alt_text.trim().length === 0) {
      findings.push({ check: "blog-media-accessibility", message: `Blog media[${index}] alt text is missing.`, severity: "error" })
    }
    if (!content.metadata.assets.includes(media.path)) {
      findings.push({ check: "blog-media-accessibility", message: `Blog media[${index}] is not referenced in metadata.assets.`, severity: "error" })
    }
  }
  return findings
}

function checkBlogLinksAndSources(content: ContentPackage): QaFinding[] {
  const blog = content.blog
  if (!blog) return []
  const findings: QaFinding[] = []
  const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)|<(https?:\/\/[^>]+)>|(?:href|src)\s*=\s*["']([^"']+)["']/gi
  for (const match of blog.body.matchAll(linkPattern)) {
    const target = (match[1] || match[2] || match[3] || "").trim()
    if (!target) continue
    if (/^(javascript|data|vbscript):/i.test(target)) {
      findings.push({ check: "blog-links-sources", message: `Unsafe link target in blog body: ${target.slice(0, 40)}`, severity: "error" })
      continue
    }
    if (!/^(https?:\/\/|mailto:|\/|#|\.\/|\.\.\/)/i.test(target)) {
      findings.push({ check: "blog-links-sources", message: `Blog link target is not an allowed URL or path: ${target.slice(0, 60)}`, severity: "warning" })
    }
  }
  for (const [index, source] of blog.sources.entries()) {
    let parsed: URL
    try { parsed = new URL(source.url) } catch {
      findings.push({ check: "blog-links-sources", message: `Blog source[${index}] has an invalid URL.`, severity: "error" })
      continue
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      findings.push({ check: "blog-links-sources", message: `Blog source[${index}] uses an unsupported URL scheme.`, severity: "error" })
    }
    if (source.title.trim().length === 0) {
      findings.push({ check: "blog-links-sources", message: `Blog source[${index}] title is empty.`, severity: "warning" })
    }
  }
  if (blog.sources.length === 0 && /\b(?:laut|quelle|studie|bericht|dpa|kna|epd)\b/i.test(blog.body)) {
    findings.push({ check: "blog-links-sources", message: "Blog body references external facts or sources without a source list entry.", severity: "warning" })
  }
  return findings
}

function checkBlogPrivacyRights(content: ContentPackage): QaFinding[] {
  const blog = content.blog
  if (!blog) return []
  const findings: QaFinding[] = []
  const publicCopy = [blog.title, blog.excerpt, blog.body, ...blog.media.map((item) => item.caption ?? "")].join("\n")
  if (/\b(?:vertraulich|streng geheim|nicht zur veröffentlichung|privatadresse|telefonnummer|e-mail-adresse|kindeswohl)\b/i.test(publicCopy)) {
    findings.push({ check: "blog-privacy-rights", message: "Blog copy may contain private or confidential information. Verify consent and redaction before approval.", severity: "warning" })
  }
  for (const media of blog.media) {
    if (!media.credit || media.credit.trim().length === 0) {
      findings.push({ check: "blog-privacy-rights", message: `Blog media "${media.path}" has no image credit/rights note.`, severity: "warning" })
    }
  }
  if (/<script\b|on\w+\s*=/i.test(blog.body)) {
    findings.push({ check: "blog-privacy-rights", message: "Blog Markdown body contains raw HTML scripting or event attributes; remove them before publication.", severity: "error" })
  }
  return findings
}

function flattenFindings(checks: QaCheckResult[], severity: QaSeverity): string[] {
  return checks
    .flatMap((check) => check.findings)
    .filter((finding) => finding.severity === severity)
    .map((finding) => finding.message)
}

function resolveStatusAfterQa(
  status: ContentPackage["status"],
  readyForApproval: boolean
): ContentPackage["status"] {
  if (!readyForApproval) {
    return status
  }

  if (status === "Idee" || status === "in Arbeit") {
    return "zur Prüfung"
  }

  return status
}

function collectPublicText(content: ContentPackage): string {
  return [
    content.editorial_core.title,
    content.editorial_core.main_message,
    content.platforms.facebook.headline,
    content.platforms.facebook.text,
    content.platforms.instagram.caption,
    ...content.platforms.instagram.carousel.map((card) => card.text),
    content.platforms.mastodon.text,
    content.platforms.bluesky?.text ?? "",
    ...content.platforms.story.slides.map((slide) => slide.text),
    content.platforms.reel.hook,
    content.platforms.reel.script
  ]
    .join("\n")
    .trim()
}

function requiresScriptureCitation(
  post: CalendarPost,
  content: ContentPackage
): boolean {
  if (post.liturgische_quelle) {
    return true
  }

  return /\bwochen(?:spruch)?\b/i.test(post.rubrik) || /\bwochen(?:spruch)?\b/i.test(content.editorial_core.title)
}

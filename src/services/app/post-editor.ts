import type { ContentPackage } from "../../domain/content.js"
import { resolvePublicationPlatforms as resolvePlatformsFromReview, resolvePublicationScheduledAt as resolveScheduledFromReview } from "../review/review-service.js"
import type { RuntimeConfig } from "../../config/runtime-config.js"
import type { PublicationPlatform } from "../publishing/types.js"

export interface PostDraftPatch {
  title?: string
  mainMessage?: string
  audience?: string
  tone?: string[]
  sourceNotes?: string[]
  facebookHeadline?: string
  facebookText?: string
  instagramCaption?: string
  instagramCarousel?: Array<{ type: string; text: string }>
  mastodonText?: string
  blueskyText?: string
  storySlides?: string[]
  reelHook?: string
  reelScript?: string
  reelShots?: string[]
  reelDurationSeconds?: number
  visualConcept?: string
  fluxPrompt?: string
  negativePrompt?: string
  visualFormats?: string[]
  altText?: string
  blog?: Record<string, unknown> | null | undefined
  channels?: { social?: boolean; blog?: boolean }
}

export const allowedContentStatusTransitions: Record<string, string[]> = {
  "Idee": ["in Arbeit", "verworfen"],
  "in Arbeit": ["zur Prüfung", "verworfen"],
  "zur Prüfung": ["in Arbeit", "freigegeben", "verworfen"],
  "freigegeben": ["in Arbeit", "verworfen"],
  "terminiert": ["in Arbeit", "verworfen"],
  "veröffentlicht": [],
  "verworfen": ["in Arbeit"]
}

/** Applies a validated partial structured edit while resetting approval state. */
export function updatePostDraftPatch(existing: ContentPackage, patch: PostDraftPatch): ContentPackage {
  const next: ContentPackage = structuredClone(existing)
  const editorial = { ...next.editorial_core }
  if (patch.title !== undefined) editorial.title = patch.title
  if (patch.mainMessage !== undefined) editorial.main_message = patch.mainMessage
  if (patch.audience !== undefined) editorial.audience = patch.audience
  if (patch.tone !== undefined) editorial.tone = patch.tone.length > 0 ? patch.tone : editorial.tone
  if (patch.sourceNotes !== undefined) editorial.source_notes = patch.sourceNotes
  next.editorial_core = editorial

  if (patch.facebookHeadline !== undefined) next.platforms.facebook.headline = patch.facebookHeadline
  if (patch.facebookText !== undefined) next.platforms.facebook.text = patch.facebookText
  if (patch.instagramCaption !== undefined) next.platforms.instagram.caption = patch.instagramCaption
  if (patch.instagramCarousel !== undefined) next.platforms.instagram.carousel = patch.instagramCarousel
  if (patch.mastodonText !== undefined) next.platforms.mastodon.text = patch.mastodonText
  if (patch.blueskyText !== undefined) next.platforms.bluesky = { text: patch.blueskyText }
  if (patch.storySlides !== undefined) {
    next.platforms.story = {
      slides: patch.storySlides.length > 0
        ? patch.storySlides.map((text) => ({ text }))
        : [{ text: "" }]
    }
  }
  if (patch.reelHook !== undefined) next.platforms.reel.hook = patch.reelHook
  if (patch.reelScript !== undefined) next.platforms.reel.script = patch.reelScript
  if (patch.reelShots !== undefined) next.platforms.reel.shots = patch.reelShots
  if (patch.reelDurationSeconds !== undefined) next.platforms.reel.duration_seconds = patch.reelDurationSeconds

  if (patch.visualConcept !== undefined) next.visual.concept = patch.visualConcept
  if (patch.fluxPrompt !== undefined) next.visual.flux_prompt = patch.fluxPrompt
  if (patch.negativePrompt !== undefined) next.visual.negative_prompt = patch.negativePrompt
  if (patch.visualFormats !== undefined) next.visual.formats = patch.visualFormats
  if (patch.altText !== undefined) next.visual.alt_text = patch.altText

  if (patch.blog !== undefined) {
    const updatedBlog = applyBlogPatch(next, patch.blog)
    if (updatedBlog === undefined) delete next.blog
    else next.blog = updatedBlog
  }
  if (patch.channels !== undefined) {
    next.channels = {
      ...(next.channels ?? {}),
      ...(patch.channels.social !== undefined ? { social: patch.channels.social } : {}),
      ...(patch.channels.blog !== undefined ? { blog: patch.channels.blog } : {})
    }
  }
  next.status = existing.status === "verworfen" ? "verworfen" : "in Arbeit"
  next.qa = { ...existing.qa, approved: false }
  return next
}

/** Applies a blog payload update or channel switch to a content package. */
export function updateBlogDraft(
  existing: ContentPackage,
  blogInput: unknown,
  channels?: { social?: boolean; blog?: boolean }
): ContentPackage {
  const next = structuredClone(existing)
  if (blogInput !== null && blogInput !== undefined) {
    next.blog = applyBlogPatch(existing, blogInput as Record<string, unknown>)
    if (!next.channels) next.channels = {}
    next.channels = { ...next.channels, blog: channels?.blog ?? true }
  }
  if (channels?.social !== undefined || channels?.blog !== undefined) {
    next.channels = {
      ...(next.channels ?? {}),
      ...(channels.social !== undefined ? { social: channels.social } : {}),
      ...(channels.blog !== undefined ? { blog: channels.blog } : {})
    }
  }
  next.status = existing.status === "verworfen" ? "verworfen" : "in Arbeit"
  next.qa = { ...existing.qa, approved: false }
  return next
}

function applyBlogPatch(
  existing: ContentPackage,
  patch: unknown
): ContentPackage["blog"] {
  if (patch === null) return undefined
  if (typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Blog payload must be an object or null.")
  }
  const base = existing.blog ?? {
    title: existing.editorial_core.title,
    slug: "",
    excerpt: "",
    body: "",
    author: "",
    categories: [],
    tags: [],
    media: [],
    sources: []
  }
  const merged = {
    ...base,
    ...(patch as Record<string, unknown>)
  }
  // Preserve arrays/defaults if omitted.
  merged.categories = Array.isArray(merged.categories) ? merged.categories : []
  merged.tags = Array.isArray(merged.tags) ? merged.tags : []
  merged.media = Array.isArray(merged.media) ? merged.media : []
  merged.sources = Array.isArray(merged.sources) ? merged.sources : []
  merged.excerpt = typeof merged.excerpt === "string" ? merged.excerpt : ""
  merged.author = typeof merged.author === "string" ? merged.author : ""
  merged.title = typeof merged.title === "string" ? merged.title : ""
  merged.slug = typeof merged.slug === "string" ? merged.slug : ""
  merged.body = typeof merged.body === "string" ? merged.body : ""
  return merged as NonNullable<ContentPackage["blog"]>
}

export function resolvePublicationPlatforms(value: string): PublicationPlatform[] {
  return resolvePlatformsFromReview(value)
}

export function resolvePublicationScheduledAt(
  date: string,
  publicationTime: string | undefined,
  runtimeConfig: RuntimeConfig,
  platform: PublicationPlatform
): string {
  return resolveScheduledFromReview(date, publicationTime, runtimeConfig, platform)
}

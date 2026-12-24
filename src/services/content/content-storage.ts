import { access, mkdir, rm } from "node:fs/promises"
import { constants } from "node:fs"
import { dirname, join } from "node:path"

import type { CalendarPost } from "../../domain/calendar.js"
import type { ContentPackage } from "../../domain/content.js"
import { CalendarValidationError } from "../calendar/errors.js"
import { atomicWriteFile } from "../storage/file-lock.js"
import { contentPackageSchema } from "./content-schema.js"
import { computeContentFingerprint, computeContentRevision } from "./revision.js"

/**
 * Computes all file paths used for a content generation result.
 *
 * @param outputRoot Root output directory.
 * @param post Source calendar post.
 * @returns Content output paths for the post.
 */
export function getContentOutputPaths(
  outputRoot: string,
  post: Pick<CalendarPost, "datum" | "id">
): ContentOutputPaths {
  const baseDir = join(outputRoot, post.datum, post.id)

  return {
    baseDir,
    contentPath: join(baseDir, "content.json"),
    rawResponsePath: join(baseDir, "raw-openai-response.json"),
    publicationApprovalPath: join(baseDir, "publication-approval.json")
  }
}

/**
 * Prevents accidental overwrite of an existing final content package.
 *
 * @param contentPath Target content file path.
 * @param force Whether overwrite is explicitly allowed.
 * @throws {Error} If the file already exists and `force` is false.
 */
export async function assertWritableContentTarget(
  contentPath: string,
  force: boolean
): Promise<void> {
  const exists = await pathExists(contentPath)

  if (exists && !force) {
    throw new Error(
      `Content package already exists at "${contentPath}". Use --force to overwrite it.`
    )
  }
}

/**
 * Writes a JSON document atomically with pretty formatting.
 *
 * @param path Target file path.
 * @param value Serializable value.
 */
export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Reads a JSON document from disk.
 *
 * @param path File path to read.
 * @returns Parsed JSON value.
 */
export async function readJsonFile<T>(path: string): Promise<T> {
  const fileContent = await import("node:fs/promises").then(({ readFile }) => readFile(path, "utf8"))
  return JSON.parse(fileContent) as T
}

/**
 * Reads and validates a content package from disk.
 *
 * @param path File path to the content package.
 * @returns Parsed content package.
 */
export async function readContentPackage(path: string): Promise<ContentPackage> {
  const exists = await pathExists(path)

  if (!exists) {
    throw new CalendarValidationError(
      `Content package not found at "${path}". Run content generation first.`
    )
  }

  const parsed = contentPackageSchema.parse(await readJsonFile(path)) as ContentPackage
  return withOptionalDefaults(parsed)
}

/** Ensures compatibility with packages written before optional channel/blog fields existed. */
function withOptionalDefaults(content: ContentPackage): ContentPackage {
  return content
}

/**
 * Ensures a content package has reached approval before downstream processing.
 *
 * @param content Parsed content package.
 * @param contentPath Source file path for error reporting.
 */
export function assertContentApproved(
  content: ContentPackage,
  contentPath: string
): void {
  if (content.status !== "freigegeben") {
    throw new CalendarValidationError(
      `Content package "${contentPath}" is still "${content.status}". Run QA first and only continue after it is marked "freigegeben".`
    )
  }
}

/**
 * Checks whether a file path exists.
 *
 * @param path File path to check.
 * @returns True when the path exists.
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Content output paths for one post.
 */
export interface ContentOutputPaths {
  baseDir: string
  contentPath: string
  rawResponsePath: string
  publicationApprovalPath: string
}

/** Persisted, explicit permission to send this post to external platforms. */
export interface PublicationApproval {
  approved: true
  approvedAt: string
  /** Semantic content revision this approval belongs to. */
  contentRevision?: string
  /** Digest over referenced asset/media bytes. */
  filesDigest?: string
  /** Destinations this approval was granted for (platforms), when bound. */
  destinations?: string[]
}

/** Reads the separate publication permission without changing the content package. */
export async function isPublicationApproved(
  path: string,
  expected?: { contentRevision?: string; filesDigest?: string; platform?: string }
): Promise<boolean> {
  if (!(await pathExists(path))) return false
  try {
    const approval = await readJsonFile<Partial<PublicationApproval>>(path)
    if (approval.approved !== true) return false
    if (
      expected?.contentRevision &&
      approval.contentRevision &&
      approval.contentRevision !== expected.contentRevision
    ) {
      return false
    }
    if (
      expected?.filesDigest &&
      approval.filesDigest &&
      approval.filesDigest !== expected.filesDigest
    ) {
      return false
    }
    if (
      expected?.platform &&
      Array.isArray(approval.destinations) &&
      approval.destinations.length > 0 &&
      !approval.destinations.includes(expected.platform)
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}

/** Reads the raw publication approval document for status display. */
export async function readPublicationApproval(
  path: string
): Promise<PublicationApproval | undefined> {
  if (!(await pathExists(path))) return undefined
  try {
    const approval = await readJsonFile<Partial<PublicationApproval>>(path)
    return approval.approved === true
      ? {
          approved: true,
          approvedAt: typeof approval.approvedAt === "string" ? approval.approvedAt : "",
          contentRevision: approval.contentRevision,
          filesDigest: approval.filesDigest,
          destinations: Array.isArray(approval.destinations) ? approval.destinations : undefined
        }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Grants explicit publication permission for a content package. When content
 * is supplied, approval is bound to its semantic revision and asset bytes.
 */
export async function approvePublication(
  path: string,
  binding?: { content: ContentPackage; baseDir: string; destinations?: string[] }
): Promise<PublicationApproval> {
  const fingerprint = binding
    ? await computeContentFingerprint(binding.content, binding.baseDir)
    : undefined
  const approval: PublicationApproval = {
    approved: true,
    approvedAt: new Date().toISOString(),
    contentRevision: fingerprint?.contentRevision,
    filesDigest: fingerprint?.filesDigest,
    ...(binding?.destinations && binding.destinations.length > 0 ? { destinations: [...new Set(binding.destinations)] } : {})
  }
  await writeJsonFile(path, approval)
  return approval
}

/** Revokes publication permission whenever the approved content changes. */
export async function revokePublicationApproval(path: string): Promise<void> {
  await rm(path, { force: true })
}

/**
 * Invalidates approval and removes queued (not yet published) publication jobs
 * whenever approved content or assets are edited. Published history is kept.
 */
export async function invalidatePublicationForChangedContent(
  outputRoot: string,
  post: { id: string; datum: string },
  reason = "Inhalt oder Assets wurden nach der Freigabe geändert."
): Promise<void> {
  const paths = getContentOutputPaths(outputRoot, post)
  await revokePublicationApproval(paths.publicationApprovalPath)
  const jobsPath = join(outputRoot, "publication-jobs.json")
  if (!(await pathExists(jobsPath))) return
  try {
    const jobs = await readJsonFile<Array<Record<string, unknown>>>(jobsPath)
    const kept = jobs.filter((job) => {
      if (job.postId !== post.id) return true
      if (job.status === "published") return true
      return false
    })
    if (kept.length !== jobs.length) {
      await mkdir(dirname(jobsPath), { recursive: true })
      await writeJsonFile(jobsPath, kept)
    }
    const journalPath = join(outputRoot, "publication-invalidation.json")
    const existing = (await pathExists(journalPath))
      ? await readJsonFile<unknown[]>(journalPath).catch(() => [])
      : []
    const next = [
      ...existing,
      {
        at: new Date().toISOString(),
        postId: post.id,
        reason,
        removedJobs: jobs.length - kept.length
      }
    ].slice(-200)
    await writeJsonFile(journalPath, next)
  } catch {
    // A corrupt queue must not block correcting content; it will be reported by the queue UI.
  }
}

/** Validates and returns a current content revision/fingerprint pair. */
export async function getContentBinding(content: ContentPackage, baseDir: string) {
  return computeContentFingerprint(content, baseDir)
}

/** Convenience for callers that only need the content hash. */
export function getContentRevision(content: ContentPackage): string {
  return computeContentRevision(content)
}

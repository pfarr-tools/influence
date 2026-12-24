import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { pathExists, readJsonFile, writeJsonFile } from "../content/content-storage.js"
import { withFileLock } from "../storage/file-lock.js"
import type { PublicationJob, PublicationPlatform, PublicationStatus } from "./types.js"

const fileName = "publication-jobs.json"
const publishedFileName = "published.json"

/** File-backed, cross-process-locked store for publication jobs and audit information. */
export class PublicationJobStore {
  readonly path: string
  private readonly outputRoot: string

  constructor(outputRoot: string) {
    this.outputRoot = outputRoot
    this.path = join(outputRoot, fileName)
  }

  async list(): Promise<PublicationJob[]> {
    return withFileLock(this.path, async () => this.listUnlocked())
  }

  private async listUnlocked(): Promise<PublicationJob[]> {
    const jobs = await readActiveJobs(this.path)
    const published = jobs.filter((job) => job.status === "published")
    if (published.length === 0) return jobs
    for (const job of published) await this.archive(job)
    const activeJobs = jobs.filter((job) => job.status !== "published")
    await writeJsonFile(this.path, activeJobs)
    return activeJobs
  }

  /** Returns active and archived jobs belonging to one post. */
  async listForPost(postId: string, contentDate: string): Promise<PublicationJob[]> {
    const activeJobs = (await this.list()).filter((job) => job.postId === postId)
    return [...activeJobs, ...(await this.readArchived(postId, contentDate))]
  }

  async listArchived(postId: string, contentDate: string): Promise<PublicationJob[]> {
    return this.readArchived(postId, contentDate)
  }

  private async readArchived(postId: string, contentDate: string): Promise<PublicationJob[]> {
    const path = join(this.outputRoot, contentDate, postId, publishedFileName)
    try {
      return await readJsonFile<PublicationJob[]>(path)
    } catch {
      return []
    }
  }

  async get(id: string): Promise<PublicationJob | undefined> {
    return (await this.list()).find((job) => job.id === id)
  }

  async save(job: PublicationJob): Promise<PublicationJob> {
    return withFileLock(this.path, async () => {
      const jobs = await readActiveJobs(this.path)
      const index = jobs.findIndex((item) => item.id === job.id)
      if (job.status === "published") {
        await this.archiveUnlocked(job)
        if (index !== -1) jobs.splice(index, 1)
      } else if (index === -1) jobs.push(job)
      else jobs[index] = job
      await writeJsonFile(this.path, jobs)
      return job
    })
  }

  async remove(id: string): Promise<void> {
    return withFileLock(this.path, async () => {
      const jobs = await readActiveJobs(this.path)
      const remainingJobs = jobs.filter((job) => job.id !== id)
      if (remainingJobs.length !== jobs.length) await writeJsonFile(this.path, remainingJobs)
    })
  }

  async reschedule(id: string, scheduledAt: string): Promise<PublicationJob> {
    return withFileLock(this.path, async () => {
      const jobs = await readActiveJobs(this.path)
      const index = jobs.findIndex((job) => job.id === id)
      if (index === -1) throw new Error(`Publication Job "${id}" nicht gefunden.`)
      const job = jobs[index]!
      if (["processing", "pushing", "build_pending", "published"].includes(job.status)) {
        throw new Error("Dieser Job kann nicht mehr umgeplant werden.")
      }
      const updated = {
        ...job,
        scheduledAt,
        status: "scheduled" as PublicationStatus,
        phase: "queued" as const,
        lastError: null,
        updatedAt: new Date().toISOString()
      }
      jobs[index] = updated
      await writeJsonFile(this.path, jobs)
      return updated
    })
  }

  async duplicate(id: string): Promise<PublicationJob> {
    const source = await this.get(id)
    if (!source) throw new Error(`Publication Job "${id}" nicht gefunden.`)
    if (["processing", "pushing", "build_pending", "published"].includes(source.status)) {
      throw new Error("Dieser Job kann nicht dupliziert werden.")
    }
    return this.create({
      postId: source.postId,
      contentDate: source.contentDate,
      platform: source.platform,
      format: source.format,
      scheduledAt: source.scheduledAt,
      timezone: source.timezone,
      status: source.scheduledAt ? "scheduled" : "approved",
      text: source.text,
      assets: [...source.assets],
      altTexts: [...source.altTexts],
      contentRevision: source.contentRevision
    })
  }

  /** Acquires a durable processing lease; returns false when another worker owns it. */
  async claimLease(id: string, owner: string, ttlMs = 5 * 60 * 1000): Promise<boolean> {
    return withFileLock(this.path, async () => {
      const jobs = await readActiveJobs(this.path)
      const index = jobs.findIndex((job) => job.id === id)
      if (index === -1) return false
      const job = jobs[index]!
      const now = Date.now()
      if (
        job.processingLease &&
        job.processingLease.owner !== owner &&
        Date.parse(job.processingLease.expiresAt) > now
      ) {
        return false
      }
      jobs[index] = {
        ...job,
        processingLease: {
          owner,
          acquiredAt: new Date().toISOString(),
          expiresAt: new Date(now + ttlMs).toISOString()
        },
        updatedAt: new Date().toISOString()
      }
      await writeJsonFile(this.path, jobs)
      return true
    })
  }

  async releaseLease(id: string, owner: string): Promise<void> {
    return withFileLock(this.path, async () => {
      const jobs = await readActiveJobs(this.path)
      const index = jobs.findIndex((job) => job.id === id)
      if (index === -1) return
      const job = jobs[index]!
      if (job.processingLease?.owner !== owner) return
      jobs[index] = { ...job, processingLease: null }
      await writeJsonFile(this.path, jobs)
    })
  }

  async saveClaimed(id: string, owner: string, update: (job: PublicationJob) => PublicationJob): Promise<PublicationJob> {
    return withFileLock(this.path, async () => {
      const jobs = await readActiveJobs(this.path)
      const index = jobs.findIndex((job) => job.id === id)
      if (index === -1) throw new Error(`Publication Job "${id}" nicht gefunden.`)
      const current = jobs[index]!
      if (current.processingLease && current.processingLease.owner !== owner && Date.parse(current.processingLease.expiresAt) > Date.now()) {
        throw new Error(`Publication Job "${id}" is leased by another worker.`)
      }
      const next = update(current)
      if (next.status === "published") {
        await this.archiveUnlocked(next)
        jobs.splice(index, 1)
      } else {
        jobs[index] = next
      }
      await writeJsonFile(this.path, jobs)
      return next
    })
  }

  /** Moves a completed job from the queue into the post-local publication history. */
  async archive(job: PublicationJob): Promise<void> {
    await withFileLock(this.archivePath(job), async () => this.archiveUnlocked(job))
  }

  private async archiveUnlocked(job: PublicationJob): Promise<void> {
    const path = this.archivePath(job)
    const archived = (await pathExists(path))
      ? await readJsonFile<PublicationJob[]>(path)
      : []
    const index = archived.findIndex((item) => item.id === job.id)
    if (index === -1) archived.push(job)
    else archived[index] = job
    await writeJsonFile(path, archived)
  }

  private archivePath(job: PublicationJob): string {
    return join(this.outputRoot, job.contentDate, job.postId, publishedFileName)
  }

  async create(input: CreatePublicationJobInput): Promise<PublicationJob> {
    const now = new Date().toISOString()
    return this.save({
      ...input,
      id: randomUUID(),
      phase: input.status === "scheduled" ? "queued" : "queued",
      attemptCount: 0,
      remoteId: null,
      remoteUrl: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      responseMetadata: null,
      retryHistory: [],
      processingLease: null
    })
  }
}

async function readActiveJobs(path: string): Promise<PublicationJob[]> {
  try {
    const value = await readJsonFile<PublicationJob[]>(path)
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

export interface CreatePublicationJobInput {
  postId: string
  contentDate: string
  platform: PublicationPlatform
  format: string
  scheduledAt: string | null
  timezone: string
  status: PublicationStatus
  text: string
  assets: string[]
  altTexts: string[]
  contentRevision?: string
  dependsOnBlogDeployment?: boolean
}

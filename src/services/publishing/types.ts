import type { ContentPackage } from "../../domain/content.js"

/** Platforms supported by the publication queue. */
export type PublicationPlatform =
  | "instagram"
  | "mastodon"
  | "threads"
  | "bluesky"
  | "linkedin"
  | "facebook"
  | "blog"

/** Persistent state of a publication job. */
export type PublicationStatus =
  | "draft"
  | "approved"
  | "scheduled"
  | "pushing"
  | "processing"
  | "build_pending"
  | "build_failed"
  | "published"
  | "failed"

/** High-level publication phase used to show deployment progress. */
export type PublicationPhase =
  | "queued"
  | "validating"
  | "pushing"
  | "commit_pushed"
  | "build_pending"
  | "build_failed"
  | "waiting_dependency"
  | "deployed"
  | "failed"
  | "cancelled"
  | "invalidated"

export interface PublicationLease {
  owner: string
  acquiredAt: string
  expiresAt: string
}

export interface PublicationDeploymentState {
  status: "pending" | "deployed" | "failed"
  checkedAt: string
  detail?: string
  buildStatus?: string
  liveUrl?: string
  timedOut?: boolean
}

/** A single publication attempt managed by Influence. */
export interface PublicationJob {
  id: string
  postId: string
  contentDate: string
  platform: PublicationPlatform
  format: string
  scheduledAt: string | null
  timezone: string
  status: PublicationStatus
  phase?: PublicationPhase
  attemptCount: number
  remoteId: string | null
  remoteUrl: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
  text: string
  assets: string[]
  altTexts: string[]
  responseMetadata: Record<string, unknown> | null
  retryHistory: Array<{ at: string; error: string; attempt: number }>
  /** Semantic content revision that was approved when this job was created. */
  contentRevision?: string
  /** Durable processing lease preventing competing workers from running one job twice. */
  processingLease?: PublicationLease | null
  /** Blog/Git publication target details. */
  commitSha?: string | null
  permalink?: string | null
  target?: {
    articleId?: string
    articlePath?: string
    assetPaths?: string[]
    permalink?: string
  } | null
  deployment?: PublicationDeploymentState | null
  invalidatedReason?: string | null
  publishedAt?: string | null
  /** Explicitly wait for the blog article's deployment before publishing a social derivative. */
  dependsOnBlogDeployment?: boolean
}

/** Data adapters receive for one publication attempt. */
export interface PublicationPayload {
  job: PublicationJob
  content: ContentPackage
  assetPaths: string[]
}

/** Result returned by a platform adapter. */
export interface PublicationResult {
  remoteId: string
  remoteUrl?: string
  metadata?: Record<string, unknown>
  commitSha?: string
  permalink?: string
  target?: PublicationJob["target"]
  /** Blog-style adapters may report a deployment that is not yet confirmed. */
  deployment?: PublicationDeploymentState
}

/** Result of polling a deployment after a successful push. */
export interface DeploymentVerification {
  status: "pending" | "deployed" | "failed"
  detail?: string
  buildStatus?: string
  liveUrl?: string
  timedOut?: boolean
}

/** Mockable platform boundary; adapters must never persist credentials. */
export interface PublicationAdapter {
  readonly platform: PublicationPlatform
  publish(payload: PublicationPayload): Promise<PublicationResult>
  /** Optional post-publish deployment verification for Git/static-site adapters. */
  verifyDeployment?(payload: PublicationPayload): Promise<DeploymentVerification>
  /** Optional build-only retry that must not rewrite source or push duplicate commits. */
  retryDeployment?(payload: PublicationPayload): Promise<DeploymentVerification>
}

/** Optional platform capability state used by the review UI and exports. */
export type PlatformAvailability = "available" | "manual-only" | "unavailable"

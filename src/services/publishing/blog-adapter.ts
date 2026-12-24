import { loadBlogConfig, type BlogConfig } from "../blog/blog-config.js"
import { mapBlogArticle } from "../blog/blog-mapping.js"
import { BlogGitPublisher } from "../blog/git-blog.js"
import { getContentOutputPaths } from "../content/content-storage.js"
import type {
  DeploymentVerification,
  PublicationAdapter,
  PublicationPayload,
  PublicationPlatform,
  PublicationResult
} from "./types.js"

/** Publishes approved blog articles into a configured static-site Git repository. */
export class BlogPublicationAdapter implements PublicationAdapter {
  readonly platform: PublicationPlatform = "blog"
  private readonly publisher: BlogGitPublisher

  constructor(
    private readonly config: BlogConfig,
    private readonly stateDir: string,
    private readonly outputRoot: string,
    fetchImpl: typeof fetch = fetch
  ) {
    this.publisher = new BlogGitPublisher(config, stateDir, fetchImpl)
  }

  async publish(payload: PublicationPayload): Promise<PublicationResult> {
    const content = payload.content
    if (!content.blog) {
      throw new Error("blog: Der Beitrag enthält keinen Blog-Artikel.")
    }
    if (content.status !== "freigegeben") {
      throw new Error("blog: Der Beitrag ist nicht freigegeben.")
    }
    const existing = await this.publisher.getMapping(content.id)
    const baseDir = getContentOutputPaths(this.outputRoot, {
      id: payload.job.postId,
      datum: payload.job.contentDate
    }).baseDir
    const mapping = await mapBlogArticle(content, this.config, baseDir, {
      existingArticlePath: existing?.articlePath
    })
    const result = await this.publisher.publish(mapping)
    const buildTrigger = result.buildTrigger
    const deployment: PublicationResult["deployment"] = buildTrigger && !buildTrigger.triggered
      ? {
          status: "pending",
          checkedAt: new Date().toISOString(),
          detail: `Git push succeeded, but the optional build trigger failed: ${buildTrigger.error ?? "unknown error"}`
        }
      : undefined
    return {
      remoteId: result.commitSha,
      remoteUrl: mapping.permalink,
      commitSha: result.commitSha,
      permalink: mapping.permalink,
      target: {
        articleId: mapping.articleId,
        articlePath: result.articlePath,
        assetPaths: result.assetPaths,
        permalink: mapping.permalink
      },
      metadata: {
        articleId: mapping.articleId,
        revision: mapping.revision,
        commitSha: result.commitSha,
        permalink: mapping.permalink,
        articlePath: result.articlePath,
        assetPaths: result.assetPaths,
        existingCommit: result.existingCommit,
        buildTrigger: buildTrigger ?? null
      },
      ...(deployment ? { deployment } : {})
    }
  }

  async verifyDeployment(payload: PublicationPayload): Promise<DeploymentVerification> {
    const job = payload.job
    const commitSha = job.commitSha ?? (typeof job.responseMetadata?.commitSha === "string" ? job.responseMetadata.commitSha : "")
    const articleId = job.target?.articleId ?? payload.content.id
    const permalink = job.permalink ?? job.target?.permalink ?? job.remoteUrl ?? ""
    const revision = job.contentRevision ?? (typeof job.responseMetadata?.revision === "string" ? job.responseMetadata.revision : payload.content.id)
    if (!commitSha || !permalink) {
      return { status: "pending", detail: "Blog commit or permalink is missing; reconcile the publication job." }
    }
    const record = await this.publisher.verifyDeployment({
      articleId,
      revision,
      commitSha,
      permalink
    })
    return {
      status: record.status,
      detail: record.detail,
      buildStatus: record.buildStatus,
      liveUrl: record.liveUrl,
      timedOut: record.timedOut
    }
  }

  async retryDeployment(payload: PublicationPayload): Promise<DeploymentVerification> {
    const job = payload.job
    const commitSha = job.commitSha ?? ""
    const articleId = job.target?.articleId ?? payload.content.id
    if (!commitSha) {
      return { status: "failed", detail: "No pushed commit exists for a build-only retry." }
    }
    const trigger = await this.publisher.triggerExistingBuild(articleId, commitSha)
    if (trigger.attempted && !trigger.triggered) {
      return {
        status: "pending",
        detail: `Build-only retry could not trigger the optional build webhook: ${trigger.error ?? "unknown error"}`
      }
    }
    return this.verifyDeployment(payload)
  }
}

/** Creates the blog adapter only when a valid enabled blog configuration exists. */
export function createBlogPublicationAdapter(
  environment: Record<string, string | undefined>,
  stateDir: string,
  outputRoot: string,
  fetchImpl: typeof fetch = fetch
): PublicationAdapter | undefined {
  try {
    const config = loadBlogConfig(environment)
    if (!config) return undefined
    return new BlogPublicationAdapter(config, stateDir, outputRoot, fetchImpl)
  } catch (error) {
    // Invalid partial blog config must not break social publishing; surface clear error on publish attempts.
    const message = error instanceof Error ? error.message : String(error)
    return new MisconfiguredBlogAdapter(message)
  }
}


/** Surfaces configuration errors as a failed publication instead of silently disabling blog. */
class MisconfiguredBlogAdapter implements PublicationAdapter {
  readonly platform: PublicationPlatform = "blog"
  constructor(private readonly message: string) {}
  async publish(): Promise<PublicationResult> {
    throw new Error(`blog: Konfiguration ungültig: ${this.message}`)
  }
  async verifyDeployment(): Promise<DeploymentVerification> {
    return { status: "failed", detail: `Blog configuration invalid: ${this.message}` }
  }
}


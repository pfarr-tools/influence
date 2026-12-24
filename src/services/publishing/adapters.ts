import type { PublicationAdapter, PublicationPayload, PublicationPlatform, PublicationResult } from "./types.js"
import { MastodonPublicationAdapter } from "./mastodon-adapter.js"
import { InstagramPublicationAdapter } from "./instagram-adapter.js"
import { ThreadsPublicationAdapter } from "./threads-adapter.js"
import { createBlueskyAdapter } from "./bluesky-adapter.js"
import { FacebookPagePublicationAdapter } from "./facebook-adapter.js"
import { createLinkedInAdapter } from "./linkedin-adapter.js"
import { MetaTokenRefreshService } from "./meta-token-refresh.js"
import { dirname, join, resolve } from "node:path"
import { defaultTokenStorePath, TokenStore } from "./token-store.js"
import { createBlogPublicationAdapter } from "./blog-adapter.js"

/** Adapter used by dry-runs and tests; it records no external side effects. */
export class DryRunPublicationAdapter implements PublicationAdapter {
  constructor(public readonly platform: PublicationPlatform) {}

  async publish(payload: PublicationPayload): Promise<PublicationResult> {
    return { remoteId: `dry-run:${payload.job.id}`, metadata: { dryRun: true, platform: this.platform } }
  }
}

/** Returns adapters without coupling the queue to credentials or SDKs. */
export function createConfiguredAdapters(environment: Record<string, string | undefined> = process.env): Map<PublicationPlatform, PublicationAdapter> {
  const adapters = new Map<PublicationPlatform, PublicationAdapter>()
  const tokenStore = new TokenStore(environment.TOKEN_STORE_PATH?.trim() || defaultTokenStorePath)
  const tokenRefresh = new MetaTokenRefreshService(tokenStore, {
    threadsApiBaseUrl: environment.THREADS_GRAPH_API_URL?.trim(),
    instagramApiBaseUrl: environment.INSTAGRAM_GRAPH_API_URL?.trim()
  })
  const facebookPageId = environment.FACEBOOK_PAGE_ID?.trim()
  const facebookToken = environment.FACEBOOK_ACCESS_TOKEN?.trim()
  const facebookBaseUrl = environment.PUBLIC_BASE_URL?.trim()
  if (facebookPageId && facebookToken && facebookBaseUrl) {
    adapters.set("facebook", new FacebookPagePublicationAdapter({
      pageId: facebookPageId,
      accessToken: facebookToken,
      publicBaseUrl: facebookBaseUrl,
      graphApiBaseUrl: environment.FACEBOOK_GRAPH_API_URL?.trim(),
      graphApiVersion: environment.FACEBOOK_GRAPH_API_VERSION?.trim()
    }))
  }
  const bluesky = createBlueskyAdapter(environment)
  if (bluesky) adapters.set("bluesky", bluesky)
  const linkedin = createLinkedInAdapter(environment)
  if (linkedin) adapters.set("linkedin", linkedin)
  const threadsToken = environment.THREADS_ACCESS_TOKEN?.trim()
  const threadsBaseUrl = environment.PUBLIC_BASE_URL?.trim()
  if (threadsToken && threadsBaseUrl) {
    adapters.set("threads", new ThreadsPublicationAdapter({
      accessToken: threadsToken,
      userId: environment.THREADS_USER_ID?.trim(),
      publicBaseUrl: threadsBaseUrl,
      graphApiBaseUrl: environment.THREADS_GRAPH_API_URL?.trim(),
      graphApiVersion: environment.THREADS_GRAPH_API_VERSION?.trim(),
      pollIntervalMs: Number(environment.THREADS_POLL_INTERVAL_MS) || undefined,
      tokenStore,
      tokenRefresh
    }))
  }
  const instagramAccountId = environment.INSTAGRAM_ACCOUNT_ID?.trim()
  const instagramToken = environment.INSTAGRAM_ACCESS_TOKEN?.trim()
  const instagramBaseUrl = environment.PUBLIC_BASE_URL?.trim()
  if (instagramAccountId && instagramToken && instagramBaseUrl) {
    adapters.set("instagram", new InstagramPublicationAdapter({
      accountId: instagramAccountId,
      accessToken: instagramToken,
      publicBaseUrl: instagramBaseUrl,
      graphApiBaseUrl: environment.INSTAGRAM_GRAPH_API_URL?.trim(),
      graphApiVersion: environment.INSTAGRAM_GRAPH_API_VERSION?.trim(),
      pollIntervalMs: Number(environment.INSTAGRAM_POLL_INTERVAL_MS) || undefined,
      tokenStore,
      tokenRefresh
    }))
  }
  const mastodonServerUrl = environment.MASTODON_SERVER_URL?.trim()
  const mastodonToken = environment.MASTODON_ACCESS_TOKEN?.trim()
  if (mastodonServerUrl && mastodonToken) {
    adapters.set("mastodon", new MastodonPublicationAdapter({
      serverUrl: mastodonServerUrl,
      accessToken: mastodonToken,
      visibility: environment.MASTODON_VISIBILITY?.trim() || "public",
      language: environment.MASTODON_LANGUAGE?.trim() || "de"
    }))
  }
  const tokenStorePath = environment.TOKEN_STORE_PATH?.trim() || defaultTokenStorePath
  const stateDir = environment.INFLUENCE_STATE_DIR?.trim() || dirname(resolve(tokenStorePath))
  const blog = createBlogPublicationAdapter(environment, stateDir, environment.OUTPUT_DIR?.trim() || "content")
  if (blog) adapters.set("blog", blog)
  return adapters
}

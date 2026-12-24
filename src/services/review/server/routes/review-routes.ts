import type { IncomingMessage, ServerResponse } from "node:http"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { tmpdir } from "node:os"
import { URL } from "node:url"

import type { Calendar } from "../../../../domain/calendar.js"
import type { RuntimeConfig } from "../../../../config/runtime-config.js"
import { loadCalendarFromFile } from "../../../calendar/calendar-service.js"
import { CalendarValidationError } from "../../../calendar/errors.js"
import type { ContentGeneratorDependencies } from "../../../content/content-generator.js"
import type { ImageModelClient } from "../../../image/flux-client.js"
import type { HtmlRenderClient } from "../../../render/index.js"
import type { JsonChatModelClient } from "../../content-chat-service.js"
import {
  assetUploadResponseSchema,
  chatSessionResponseSchemaPublic,
  jsonDocumentResponseSchema,
  jsonDocumentSaveResponseSchema,
  noticeResponseSchema,
  publicationQueueResponseSchemaPublic,
  postDetailResponseSchemaPublic,
  publicationPlatformSchemaPublic,
  reviewActionSchemaPublic,
  voiceoverUploadResponseSchema,
  weekActionSchemaPublic,
  weekOverviewResponseSchemaPublic
} from "../contracts/review-contracts.js"
import {
  uploadPostAsset,
  uploadVoiceoverAsset
} from "../controllers/asset-controller.js"
import {
  applyChatRevision,
  createChatSession,
  getChatSession,
  requestChatRevision,
  streamChatRevision,
  streamChatMessage,
  sendChatMessage
} from "../controllers/chat-controller.js"
import {
  getPlanJson,
  getPostJson,
  savePlanJson,
  savePostJson
} from "../controllers/json-editor-controller.js"
import {
  downloadPostExport,
  getPostDetail,
  getWeekOverview,
  getPublicationQueue,
  reschedulePublicationJob,
  removePublicationJob,
  duplicatePublicationJob,
  retryPublicationJob,
  moveWeekPost,
  cancelScheduledPublication,
  reschedulePost,
  runPostAction,
  publishPostNow,
  runWeekAction
} from "../controllers/workflow-controller.js"
import { isValidationError, respondJson } from "../responses/json-response.js"
import { mastodonOAuthCallbackPath, type MastodonOAuthService } from "../../../publishing/mastodon-adapter.js"
import { threadsOAuthCallbackPath, type ThreadsOAuthService } from "../../../publishing/threads-adapter.js"
import { facebookOAuthCallbackPath, type FacebookOAuthService } from "../../../publishing/facebook-adapter.js"
import { instagramOAuthCallbackPath, type InstagramOAuthService } from "../../../publishing/instagram-oauth.js"
import { syncContentRepository } from "../../../content/content-repository.js"
import { buildPublishedFeed } from "../../../publishing/published-feed.js"
import { handleOAuthHttpRequest } from "../../../oauth/oauth-http.js"
import type { McpHttpService } from "../../../mcp/mcp-http.js"
import type { OAuthService } from "../../../oauth/oauth-service.js"
import { withFileLock } from "../../../storage/file-lock.js"
import { join } from "node:path"
import {
  checkRateLimit,
  hasValidBasicAuth,
  isBasicAuthConfigured,
  validateAssetRelativePath,
  verifyAssetSignature
} from "../security/http-security.js"

export interface ReviewServerDependencies extends ContentGeneratorDependencies {
  calendar: Calendar
  chatModelClient?: JsonChatModelClient
  imageClient?: ImageModelClient
  pageRenderClient: HtmlRenderClient
  runtimeConfig: RuntimeConfig
  mastodonOAuth?: MastodonOAuthService
  threadsOAuth?: ThreadsOAuthService
  facebookOAuth?: FacebookOAuthService
  instagramOAuth?: InstagramOAuthService
  mcpService?: McpHttpService
  oauthService?: OAuthService
}

const frontendRoot = resolve(
  process.cwd(),
  "src",
  "services",
  "review",
  "frontend"
)
import type { ViteDevServer } from "vite"
let viteServerPromise: Promise<ViteDevServer> | undefined

export async function handleReviewRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ReviewServerDependencies
): Promise<void> {
  const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1")
  const method = request.method ?? "GET"
  const pathname = requestUrl.pathname

  // OAuth discovery/consent/token and MCP endpoints must not sit behind the
  // review UI Basic Auth proxy. They have their own OAuth Bearer enforcement.
  if (dependencies.oauthService) {
    try {
      if (await handleOAuthHttpRequest(request, response, dependencies.oauthService)) return
    } catch (error) {
      const status = typeof (error as { status?: number })?.status === "number" ? (error as { status: number }).status : 500
      const message = error instanceof Error ? error.message : "OAuth error."
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
      response.end(JSON.stringify({ error: "server_error", error_description: message }))
      return
    }
  }
  if (dependencies.mcpService && pathname === "/mcp") {
    try {
      await dependencies.mcpService.handle(request, response)
    } catch (error) {
      if (!response.headersSent) {
        const message = error instanceof Error ? error.message : "MCP error."
        response.writeHead(500, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
        response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message } }))
      }
    }
    return
  }

  const runtimeConfig = dependencies.runtimeConfig
  const isPublicCallback = method === "GET" && pathname.startsWith("/publish/")
  const isFileRoute = (method === "GET" || method === "HEAD") && pathname.startsWith("/files/")
  const basicAuthConfigured = isBasicAuthConfigured(runtimeConfig)
  const basicAuthValid = hasValidBasicAuth(request, runtimeConfig)

  const rate = checkRateLimit(request, runtimeConfig)
  if (!rate.allowed) {
    response.writeHead(429, {
      "content-type": "application/json; charset=utf-8",
      "retry-after": String(rate.retryAfterSeconds ?? 1),
      "cache-control": "no-store"
    })
    response.end(JSON.stringify({ error: "Zu viele Anfragen. Bitte später erneut versuchen." }))
    return
  }

  if (basicAuthConfigured && !isPublicCallback) {
    if (isFileRoute) {
      const relativePath = validateAssetRelativePath(pathname.slice("/files/".length))
      const signature = requestUrl.searchParams.get("sig")
      const signed = Boolean(runtimeConfig.assetUrlSecret) && verifyAssetSignature(
        pathname.slice("/files/".length).replace(/^\/+/, ""),
        signature,
        runtimeConfig.assetUrlSecret
      )
      if (!basicAuthValid && !signed && !relativePath) {
        sendBasicAuthChallenge(response)
        return
      }
      if (!basicAuthValid && !signed) {
        // Without a configured asset secret, a valid path still requires Basic Auth.
        sendBasicAuthChallenge(response)
        return
      }
    } else if (!basicAuthValid) {
      sendBasicAuthChallenge(response)
      return
    }
  }

  const mutating = !["GET", "HEAD", "OPTIONS"].includes(method)
  let shouldSyncContent = false
  try {
    const execute = async () => {
      // Cron jobs and the CLI can add posts while this server stays running.
      // Refresh the calendar snapshot per request so the review UI sees them
      // without requiring a service restart.
      const requestDependencies: ReviewServerDependencies = {
        ...dependencies,
        calendar: await loadCalendarFromFile(dependencies.runtimeConfig.calendarPath)
      }
      await routeReviewRequest(request, response, requestDependencies)
    }
    if (mutating) {
      await withFileLock(join(runtimeConfig.outputDir, ".writes", "content"), execute)
      shouldSyncContent = true
    } else {
      await execute()
    }
  } catch (error) {
    const explicitStatus =
      typeof (error as { statusCode?: number })?.statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : undefined
    const statusCode =
      explicitStatus ??
      (error instanceof CalendarValidationError || isValidationError(error) ||
      (error as { name?: string })?.name === "DomainError"
        ? 400
        : 500)
    const message =
      error instanceof Error ? error.message : "Unbekannter Fehler."

    if (!response.headersSent) respondJson(response, statusCode, { error: message })
  } finally {
    if (shouldSyncContent && mutating) {
      await syncContentRepository(
        `Update content: ${method} ${pathname}`,
        dependencies.runtimeConfig
      )
    }
  }
}

function sendBasicAuthChallenge(response: ServerResponse): void {
  response.writeHead(401, {
    "content-type": "application/json; charset=utf-8",
    "www-authenticate": 'Basic realm="Influence Review", charset="UTF-8"',
    "cache-control": "no-store"
  })
  response.end(JSON.stringify({ error: "Authentifizierung erforderlich." }))
}

export async function closeReviewFrontendServer(): Promise<void> {
  if (!viteServerPromise) {
    return
  }

  const viteServer = await viteServerPromise
  viteServerPromise = undefined
  await viteServer.close()
}

async function routeReviewRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ReviewServerDependencies
) {
  const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1")
  const method = request.method ?? "GET"
  const defaultDate = resolveDefaultWeekDate(
    dependencies.calendar,
    dependencies.now?.() ?? new Date()
  )

  if (requestUrl.pathname === "/admin/mastodon/oauth/start" && method === "GET") {
    if (!dependencies.mastodonOAuth) {
      respondJson(response, 503, { error: "Mastodon-OAuth ist nicht konfiguriert." })
      return
    }
    response.writeHead(302, { location: await dependencies.mastodonOAuth.begin() })
    response.end()
    return
  }

  if (requestUrl.pathname === "/admin/threads/oauth/start" && method === "GET") {
    if (!dependencies.threadsOAuth) { respondJson(response, 503, { error: "Threads-OAuth ist nicht konfiguriert." }); return }
    response.writeHead(302, { location: dependencies.threadsOAuth.begin() }); response.end(); return
  }

  if (requestUrl.pathname === "/admin/facebook/oauth/start" && method === "GET") {
    if (!dependencies.facebookOAuth) { respondJson(response, 503, { error: "Facebook-OAuth ist nicht konfiguriert." }); return }
    response.writeHead(302, { location: dependencies.facebookOAuth.begin() }); response.end(); return
  }

  if (requestUrl.pathname === "/admin/instagram/oauth/start" && method === "GET") {
    if (!dependencies.instagramOAuth) { respondJson(response, 503, { error: "Instagram-OAuth ist nicht konfiguriert." }); return }
    response.writeHead(302, { location: dependencies.instagramOAuth.begin() }); response.end(); return
  }

  if (requestUrl.pathname === instagramOAuthCallbackPath && method === "GET") {
    if (!dependencies.instagramOAuth) { respondHtml(response, 503, "Instagram-OAuth ist nicht konfiguriert."); return }
    const oauthError = requestUrl.searchParams.get("error")
    if (oauthError) { respondHtml(response, 400, `Instagram-OAuth abgebrochen: ${escapeHtml(oauthError)}`); return }
    const code = requestUrl.searchParams.get("code")
    const state = requestUrl.searchParams.get("state")
    if (!code || !state) { respondHtml(response, 400, "Instagram-OAuth: Code oder Status fehlt."); return }
    const token = await dependencies.instagramOAuth.complete(code, state)
    respondHtml(response, 200, `Instagram-OAuth erfolgreich für Konto <code>${escapeHtml(token.userId)}</code>.${token.expiresIn ? ` <p>Gültigkeit: ${escapeHtml(String(token.expiresIn))} Sekunden</p>` : ""}`)
    return
  }

  if (requestUrl.pathname === facebookOAuthCallbackPath && method === "GET") {
    if (!dependencies.facebookOAuth) { respondHtml(response, 503, "Facebook-OAuth ist nicht konfiguriert."); return }
    const oauthError = requestUrl.searchParams.get("error")
    if (oauthError) { respondHtml(response, 400, `Facebook-OAuth abgebrochen: ${escapeHtml(oauthError)}`); return }
    const code = requestUrl.searchParams.get("code")
    const state = requestUrl.searchParams.get("state")
    if (!code || !state) { respondHtml(response, 400, "Facebook-OAuth: Code oder Status fehlt."); return }
    const token = await dependencies.facebookOAuth.complete(code, state)
    respondHtml(response, 200, `Facebook-OAuth erfolgreich. Trage diesen Token als <code>FACEBOOK_ACCESS_TOKEN</code> in <code>config/.env</code> ein und starte Influence neu:<pre>${escapeHtml(token.accessToken)}</pre>${token.expiresIn ? `<p>Gültigkeit: ${escapeHtml(String(token.expiresIn))} Sekunden</p>` : ""}`)
    return
  }

  if (requestUrl.pathname === threadsOAuthCallbackPath && method === "GET") {
    if (!dependencies.threadsOAuth) { respondHtml(response, 503, "Threads-OAuth ist nicht konfiguriert."); return }
    const oauthError = requestUrl.searchParams.get("error")
    if (oauthError) { respondHtml(response, 400, `Threads-OAuth abgebrochen: ${escapeHtml(oauthError)}`); return }
    const code = requestUrl.searchParams.get("code")
    const state = requestUrl.searchParams.get("state")
    if (!code || !state) { respondHtml(response, 400, "Threads-OAuth: Code oder Status fehlt."); return }
    const token = await dependencies.threadsOAuth.complete(code, state)
    respondHtml(response, 200, `Threads-OAuth erfolgreich für Konto <code>${escapeHtml(token.userId)}</code>.${token.expiresIn ? ` <p>Gültigkeit: ${escapeHtml(String(token.expiresIn))} Sekunden</p>` : ""}`)
    return
  }

  if (requestUrl.pathname === mastodonOAuthCallbackPath && method === "GET") {
    if (!dependencies.mastodonOAuth) {
      respondHtml(response, 503, "Mastodon-OAuth ist nicht konfiguriert.")
      return
    }
    const oauthError = requestUrl.searchParams.get("error")
    if (oauthError) {
      respondHtml(response, 400, `Mastodon-OAuth abgebrochen: ${escapeHtml(oauthError)}`)
      return
    }
    const code = requestUrl.searchParams.get("code")
    const state = requestUrl.searchParams.get("state")
    if (!code || !state) {
      respondHtml(response, 400, "Mastodon-OAuth: Code oder Status fehlt.")
      return
    }
    const token = await dependencies.mastodonOAuth.complete(code, state)
    respondHtml(response, 200, `Mastodon-OAuth erfolgreich. Trage diesen Token als <code>MASTODON_ACCESS_TOKEN</code> in <code>config/.env</code> ein und starte Influence neu:<pre>${escapeHtml(token.accessToken)}</pre>${token.scope ? `<p>Scopes: ${escapeHtml(token.scope)}</p>` : ""}`)
    return
  }

  if (!defaultDate) {
    throw new CalendarValidationError("Der Kalender enthält keine Wochen.")
  }

  if (method === "GET" && requestUrl.pathname === "/api/weeks/default") {
    respondJson(response, 200, { date: defaultDate })
    return
  }

  if (method === "GET" && requestUrl.pathname === "/api/publication-queue") {
    respondJson(
      response,
      200,
      await getPublicationQueue(dependencies),
      publicationQueueResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/publication-queue\/[^/]+\/reschedule$/)
  ) {
    const jobId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/publication-queue\/([^/]+)\/reschedule$/, "$1")
    )
    respondJson(
      response,
      200,
      await reschedulePublicationJob(jobId, request, dependencies),
      publicationQueueResponseSchemaPublic
    )
    return
  }

  if (
    method === "DELETE" &&
    requestUrl.pathname.match(/^\/api\/publication-queue\/[^/]+$/)
  ) {
    const jobId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/publication-queue\//, "")
    )
    respondJson(
      response,
      200,
      await removePublicationJob(jobId, dependencies),
      publicationQueueResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/publication-queue\/[^/]+\/duplicate$/)
  ) {
    const jobId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/publication-queue\/([^/]+)\/duplicate$/, "$1")
    )
    respondJson(
      response,
      200,
      await duplicatePublicationJob(jobId, dependencies),
      publicationQueueResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/publication-queue\/[^/]+\/retry$/)
  ) {
    const jobId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/publication-queue\/([^/]+)\/retry$/, "$1")
    )
    respondJson(
      response,
      200,
      await retryPublicationJob(jobId, dependencies),
      publicationQueueResponseSchemaPublic
    )
    return
  }

  if (method === "GET" && requestUrl.pathname === "/api/feed/published.json") {
    respondJson(
      response,
      200,
      await buildPublishedFeed(
        dependencies.calendar,
        dependencies.runtimeConfig.outputDir,
        dependencies.runtimeConfig.publicBaseUrl
      )
    )
    return
  }

  if (method === "GET" && requestUrl.pathname === "/api/plan/json") {
    respondJson(response, 200, await getPlanJson(dependencies), jsonDocumentResponseSchema)
    return
  }

  if (method === "PUT" && requestUrl.pathname === "/api/plan/json") {
    respondJson(response, 200, await savePlanJson(request, dependencies), jsonDocumentSaveResponseSchema)
    return
  }

  if (requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/json$/)) {
    const postId = decodeURIComponent(requestUrl.pathname.replace(/^\/api\/posts\/([^/]+)\/json$/, "$1"))
    if (method === "GET") {
      respondJson(response, 200, await getPostJson(postId, dependencies), jsonDocumentResponseSchema)
      return
    }
    if (method === "PUT") {
      respondJson(response, 200, await savePostJson(postId, request, dependencies), jsonDocumentSaveResponseSchema)
      return
    }
  }

  if (method === "GET" && requestUrl.pathname.match(/^\/api\/weeks\/[^/]+$/)) {
    const weekDate = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/weeks\//, "")
    )
    respondJson(
      response,
      200,
      await getWeekOverview(weekDate, dependencies),
      weekOverviewResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/weeks\/[^/]+\/actions\/[^/]+$/)
  ) {
    const match = requestUrl.pathname.match(
      /^\/api\/weeks\/([^/]+)\/actions\/([^/]+)$/
    )
    const weekDate = decodeURIComponent(match?.[1] ?? "")
    const action = weekActionSchemaPublic.parse(match?.[2] ?? "")
    const force = parseForceSearchParam(requestUrl)
    respondJson(
      response,
      200,
      await runWeekAction(weekDate, action, dependencies, { force }),
      weekOverviewResponseSchemaPublic
    )
    return
  }

  if (
    method === "DELETE" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/publication\/[^/]+$/)
  ) {
    const match = requestUrl.pathname.match(
      /^\/api\/posts\/([^/]+)\/publication\/([^/]+)$/
    )
    respondJson(
      response,
      200,
      await cancelScheduledPublication(
        decodeURIComponent(match?.[1] ?? ""),
        publicationPlatformSchemaPublic.parse(decodeURIComponent(match?.[2] ?? "")),
        requestUrl.searchParams.get("format") ?? "default",
        dependencies
      ),
      postDetailResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/weeks\/[^/]+\/posts$/)
  ) {
    const weekDate = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/weeks\/([^/]+)\/posts$/, "$1")
    )
    const { parseJsonBody } = await import("../request/parse-json-body.js")
    const { postIdeaRequestSchema } =
      await import("../contracts/review-contracts.js")
    const body = postIdeaRequestSchema.parse(await parseJsonBody(request))
    const { createReviewPostIdea } =
      await import("../controllers/workflow-controller.js")
    respondJson(
      response,
      200,
      await createReviewPostIdea(weekDate, body, dependencies),
      weekOverviewResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/weeks\/[^/]+\/posts\/[^/]+\/move$/)
  ) {
    const match = requestUrl.pathname.match(
      /^\/api\/weeks\/([^/]+)\/posts\/([^/]+)\/move$/
    )
    const weekDate = decodeURIComponent(match?.[1] ?? "")
    const postId = decodeURIComponent(match?.[2] ?? "")
    respondJson(
      response,
      200,
      await moveWeekPost(weekDate, postId, request, dependencies),
      weekOverviewResponseSchemaPublic
    )
    return
  }

  if (method === "GET" && requestUrl.pathname.match(/^\/api\/posts\/[^/]+$/)) {
    const postId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/posts\//, "")
    )
    respondJson(
      response,
      200,
      await getPostDetail(postId, dependencies),
      postDetailResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/actions\/[^/]+$/)
  ) {
    const match = requestUrl.pathname.match(
      /^\/api\/posts\/([^/]+)\/actions\/([^/]+)$/
    )
    const postId = decodeURIComponent(match?.[1] ?? "")
    const action = reviewActionSchemaPublic.parse(match?.[2] ?? "")
    const force = parseForceSearchParam(requestUrl)
    respondJson(
      response,
      200,
      await runPostAction(postId, action, request, dependencies, { force }),
      postDetailResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/schedule$/)
  ) {
    const postId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/posts\/([^/]+)\/schedule$/, "$1")
    )
    respondJson(
      response,
      200,
      await reschedulePost(postId, request, dependencies),
      postDetailResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/publication\/[^/]+\/now$/)
  ) {
    const match = requestUrl.pathname.match(
      /^\/api\/posts\/([^/]+)\/publication\/([^/]+)\/now$/
    )
    respondJson(
      response,
      200,
      await publishPostNow(
        decodeURIComponent(match?.[1] ?? ""),
        publicationPlatformSchemaPublic.parse(match?.[2] ?? ""),
        dependencies
      ),
      postDetailResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/assets$/)
  ) {
    const postId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/posts\/([^/]+)\/assets$/, "$1")
    )
    respondJson(
      response,
      200,
      await uploadPostAsset(postId, request, dependencies),
      assetUploadResponseSchema
    )
    return
  }

  if (
    method === "DELETE" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/assets$/)
  ) {
    const postId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/posts\/([^/]+)\/assets$/, "$1")
    )
    const assetPath = requestUrl.searchParams.get("path") ?? ""
    const { deleteReviewAsset } =
      await import("../controllers/asset-controller.js")
    respondJson(
      response,
      200,
      await deleteReviewAsset(postId, assetPath, dependencies),
      noticeResponseSchema
    )
    return
  }

  if (
    method === "DELETE" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+$/)
  ) {
    const postId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/posts\//, "")
    )
    const { deleteReviewPost } =
      await import("../controllers/workflow-controller.js")
    respondJson(
      response,
      200,
      await deleteReviewPost(postId, dependencies),
      noticeResponseSchema
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/reel-audio$/)
  ) {
    const postId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/posts\/([^/]+)\/reel-audio$/, "$1")
    )
    respondJson(
      response,
      200,
      await uploadVoiceoverAsset(postId, request, dependencies),
      voiceoverUploadResponseSchema
    )
    return
  }

  if (
    method === "GET" &&
    requestUrl.pathname.match(/^\/api\/posts\/[^/]+\/export$/)
  ) {
    const postId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/posts\/([^/]+)\/export$/, "$1")
    )
    const result = await downloadPostExport(postId, dependencies)
    const content = await readFile(result.exportPath, "utf8")
    response.writeHead(200, {
      "content-disposition": `attachment; filename="${result.fileName}"`,
      "content-type": "application/json; charset=utf-8"
    })
    response.end(content)
    return
  }

  if (method === "POST" && requestUrl.pathname === "/api/chat/sessions") {
    respondJson(
      response,
      200,
      await createChatSession(request, dependencies),
      chatSessionResponseSchemaPublic
    )
    return
  }

  if (
    method === "GET" &&
    requestUrl.pathname.match(/^\/api\/chat\/sessions\/[^/]+$/)
  ) {
    const sessionId = decodeURIComponent(
      requestUrl.pathname.replace(/^\/api\/chat\/sessions\/([^/]+)$/, "$1")
    )
    respondJson(
      response,
      200,
      await getChatSession(sessionId, dependencies),
      chatSessionResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/chat\/sessions\/[^/]+\/messages$/)
  ) {
    const sessionId = decodeURIComponent(
      requestUrl.pathname.replace(
        /^\/api\/chat\/sessions\/([^/]+)\/messages$/,
        "$1"
      )
    )
    respondJson(
      response,
      200,
      await sendChatMessage(sessionId, request, dependencies),
      chatSessionResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(
      /^\/api\/chat\/sessions\/[^/]+\/messages\/stream$/
    )
  ) {
    const sessionId = decodeURIComponent(
      requestUrl.pathname.replace(
        /^\/api\/chat\/sessions\/([^/]+)\/messages\/stream$/,
        "$1"
      )
    )
    await streamChatMessage(sessionId, request, response, dependencies)
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/chat\/sessions\/[^/]+\/revise$/)
  ) {
    const sessionId = decodeURIComponent(
      requestUrl.pathname.replace(
        /^\/api\/chat\/sessions\/([^/]+)\/revise$/,
        "$1"
      )
    )
    respondJson(
      response,
      200,
      await requestChatRevision(sessionId, request, dependencies),
      chatSessionResponseSchemaPublic
    )
    return
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/chat\/sessions\/[^/]+\/revise\/stream$/)
  ) {
    return streamChatRevision(
      requestUrl.pathname.replace(/^\/api\/chat\/sessions\/([^/]+)\/revise\/stream$/, "$1"),
      request,
      response,
      dependencies
    )
  }

  if (
    method === "POST" &&
    requestUrl.pathname.match(/^\/api\/chat\/sessions\/[^/]+\/apply$/)
  ) {
    const sessionId = decodeURIComponent(
      requestUrl.pathname.replace(
        /^\/api\/chat\/sessions\/([^/]+)\/apply$/,
        "$1"
      )
    )
    respondJson(
      response,
      200,
      await applyChatRevision(sessionId, dependencies),
      chatSessionResponseSchemaPublic
    )
    return
  }

  if ((method === "GET" || method === "HEAD") && requestUrl.pathname.startsWith("/files/")) {
    const rawRelative = requestUrl.pathname.replace("/files/", "")
    const safeRelative = validateAssetRelativePath(rawRelative)
    if (!safeRelative) {
      respondJson(response, 404, { error: "Datei nicht gefunden." })
      return
    }
    const signature = requestUrl.searchParams.get("sig")
    if (
      dependencies.runtimeConfig.assetUrlSecret &&
      !verifyAssetSignature(rawRelative.replace(/^\/+/, ""), signature, dependencies.runtimeConfig.assetUrlSecret) &&
      !hasValidBasicAuth(request, dependencies.runtimeConfig)
    ) {
      respondJson(response, 403, { error: "Asset-Link ist nicht signiert oder abgelaufen." })
      return
    }
    await serveOutputFile(
      response,
      dependencies.runtimeConfig.outputDir,
      decodeURIComponent(safeRelative),
      method === "HEAD"
    )
    return
  }

  await serveFrontend(request, response)
}

function resolveDefaultWeekDate(calendar: Calendar, now: Date): string | undefined {
  const currentDate = formatDateInTimeZone(now, "Europe/Berlin")
  return (
    calendar.wochen.find(
      (week) =>
        week.zeitraum.von <= currentDate && currentDate <= week.zeitraum.bis
    )?.zeitraum.von ?? calendar.wochen[0]?.zeitraum.von
  )
}

function formatDateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric"
  }).formatToParts(date)
  const values = new Map(parts.map((part) => [part.type, part.value]))
  return `${values.get("year")}-${values.get("month")}-${values.get("day")}`
}

async function getViteServer() {
  if (!viteServerPromise) {
    viteServerPromise = (async () => {
      const { createServer } = await import("vite")
      const vuePlugin = (await import("@vitejs/plugin-vue")).default

      return createServer({
        appType: "spa",
        cacheDir: process.env.VITE_CACHE_DIR?.trim() || resolve(tmpdir(), "influence-vite-cache"),
        configFile: false,
        plugins: [vuePlugin()],
        publicDir: resolve(process.cwd(), "public"),
        root: frontendRoot,
        server: {
          middlewareMode: true,
          allowedHosts: true
        }
      })
    })()
  }

  return viteServerPromise
}

async function serveFrontend(
  request: IncomingMessage,
  response: ServerResponse
) {
  const viteServer = await getViteServer()
  const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
  const isHtmlRoute =
    pathname === "/" ||
    pathname.startsWith("/weeks/") ||
    pathname.startsWith("/posts/")

  if (isHtmlRoute) {
    const html = await readFile(resolve(frontendRoot, "index.html"), "utf8")
    const transformed = await viteServer.transformIndexHtml(pathname, html)
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end(transformed)
    return
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    viteServer.middlewares(request, response, (error?: unknown) => {
      if (error) {
        rejectPromise(error)
        return
      }

      resolvePromise()
    })
  })

  if (!response.writableEnded) {
    respondJson(response, 404, { error: "Nicht gefunden." })
  }
}

function respondHtml(response: ServerResponse, statusCode: number, body: string): void {
  response.writeHead(statusCode, { "content-type": "text/html; charset=utf-8" })
  response.end(`<!doctype html><meta charset="utf-8"><title>Influence Publishing</title><main style="font-family:sans-serif;max-width:50rem;margin:3rem auto"><h1>Influence Publishing</h1><p>${body}</p></main>`)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character)
}

function parseForceSearchParam(requestUrl: URL): boolean {
  return requestUrl.searchParams.get("force") === "1"
}

async function serveOutputFile(
  response: ServerResponse,
  outputRoot: string,
  relativePath: string,
  headOnly = false
) {
  const root = resolve(outputRoot)
  const filePath = resolve(root, relativePath)
  if (!filePath.startsWith(`${root}/`)) {
    respondJson(response, 404, { error: "Datei nicht gefunden." })
    return
  }
  let content: Buffer
  try {
    content = await readFile(filePath)
  } catch {
    respondJson(response, 404, { error: "Datei nicht gefunden." })
    return
  }
  const extension = filePath.split(".").at(-1)?.toLowerCase()
  const contentType =
    extension === "png"
      ? "image/png"
      : extension === "jpg" || extension === "jpeg"
        ? "image/jpeg"
        : extension === "webp"
          ? "image/webp"
          : extension === "mp4"
            ? "video/mp4"
            : extension === "mp3"
              ? "audio/mpeg"
              : extension === "m4a"
                ? "audio/mp4"
                : extension === "wav"
                  ? "audio/wav"
                  : extension === "ogg"
                    ? "audio/ogg"
                    : extension === "webm"
                      ? "audio/webm"
                      : extension === "gif"
                        ? "image/gif"
                        : extension === "pdf"
                          ? "application/pdf"
                          : "application/octet-stream"

  response.writeHead(200, {
    "cache-control": "no-store, max-age=0",
    "content-type": contentType,
    "content-length": String(content.byteLength),
    "content-security-policy": "default-src 'none'",
    "x-content-type-options": "nosniff"
  })
  response.end(headOnly ? undefined : content)
}

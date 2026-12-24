import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from "@modelcontextprotocol/sdk/types.js"

import { DomainError, redactMessage, toDomainError } from "../app/errors.js"
import type { AuditLog } from "../audit/audit-log.js"
import type { OperationManager } from "../app/operation-manager.js"
import { OAuthError, influenceScopes } from "../oauth/oauth-service.js"
import type { OAuthService } from "../oauth/oauth-service.js"
import {
  executeMcpTool,
  describeMcpTools,
  mcpToolByName,
  type McpRuntime,
  type McpToolContext
} from "./tool-registry.js"

const authContext = new AsyncLocalStorage<McpToolContext>()

interface SessionEntry {
  server: Server
  transport: StreamableHTTPServerTransport
  createdAt: number
  lastSeenAt: number
}

export interface McpHttpOptions {
  maxBodyBytes?: number
  jsonResponse?: boolean
  chatGptVerificationToken?: string
  allowedOrigins?: string[]
  resourceName?: string
  enableJsonResponse?: boolean
}

export class McpHttpService {
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly maxBodyBytes: number
  private readonly jsonResponse: boolean

  constructor(
    private readonly runtime: McpRuntime,
    private readonly options: McpHttpOptions = {}
  ) {
    this.maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024
    this.jsonResponse = options.enableJsonResponse ?? options.jsonResponse ?? true
  }

  /** Handles /mcp requests protected by OAuth Bearer token; returns false for other paths. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== "/mcp") return false
    const method = request.method ?? "GET"

    if (!["GET", "POST", "DELETE"].includes(method)) {
      sendJson(response, 405, { error: "method_not_allowed" }, { allow: "GET, POST, DELETE" })
      return true
    }

    if (!this.checkOrigin(request)) {
      sendJson(response, 403, { error: "forbidden_origin" })
      return true
    }
    if (!this.checkChatGptVerification(request)) {
      sendJson(response, 401, { error: "invalid_client_verification" })
      return true
    }

    const authHeader = request.headers.authorization
    if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
      sendBearerChallenge(response, this.runtime.oauth, undefined, influenceScopes.join(" "))
      return true
    }
    const token = authHeader.replace(/^Bearer\s+/i, "").trim()
    let verified: Awaited<ReturnType<OAuthService["verifyAccessToken"]>>
    try {
      verified = await this.runtime.oauth.verifyAccessToken(token)
    } catch (error) {
      const description = error instanceof OAuthError ? error.description : "Invalid access token."
      sendBearerChallenge(response, this.runtime.oauth, { error: "invalid_token", description }, influenceScopes.join(" "))
      return true
    }

    const context: McpToolContext = {
      subject: verified.subject,
      clientId: verified.clientId,
      scopes: verified.scopes,
      resource: verified.resource
    }

    if (method === "POST") {
      const rawBody = await readBody(request, this.maxBodyBytes)
      if (rawBody === undefined) {
        sendJson(response, 413, { error: "request_too_large" })
        return true
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        sendJson(response, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" }
        })
        return true
      }

      const sessionHeader = headerValue(request.headers["mcp-session-id"])
      const isInitialize = isInitializeRequest(parsed)
      let entry: SessionEntry | undefined
      if (sessionHeader) {
        entry = this.sessions.get(sessionHeader)
        if (!entry) {
          sendJson(response, 404, {
            jsonrpc: "2.0",
            id: extractRequestId(parsed),
            error: { code: -32001, message: "Session not found" }
          })
          return true
        }
        entry.lastSeenAt = Date.now()
      } else if (isInitialize) {
        entry = await this.createSession()
      } else {
        sendJson(response, 400, {
          jsonrpc: "2.0",
          id: extractRequestId(parsed),
          error: { code: -32000, message: "Bad Request: missing Mcp-Session-Id after initialization" }
        })
        return true
      }

      // HTTP-level insufficient_scope challenge keeps tool discovery complete while enforcing step-up.
      const insufficient = this.checkToolScopeChallenge(parsed, context)
      if (insufficient) {
        await this.runtime.audit.append({
          principal: context.subject,
          clientId: context.clientId,
          scope: context.scopes.join(" "),
          operation: insufficient.toolName,
          outcome: "denied",
          error: `insufficient_scope: ${insufficient.requiredScopes.join(" ")}`,
          details: { requiredScopes: insufficient.requiredScopes.join(" "), transport: "mcp" }
        }).catch(() => undefined)
        sendInsufficientScopeChallenge(response, this.runtime.oauth, insufficient.requiredScopes, insufficient.toolName, extractRequestId(parsed))
        return true
      }

      setRequestAuth(request, verified, context)
      await authContext.run(context, async () => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await entry!.transport.handleRequest(request as any, response, parsed)
        } catch (error) {
          if (!response.headersSent) {
            sendJson(response, 500, { error: "internal_error", message: redactMessage(error instanceof Error ? error.message : String(error)) })
          } else {
            response.end()
          }
        }
      })
      return true
    }

    // GET SSE stream and DELETE session termination require an existing session.
    const sessionHeader = headerValue(request.headers["mcp-session-id"])
    if (!sessionHeader) {
      sendJson(response, 400, { error: "missing_mcp_session_id" })
      return true
    }
    const entry = this.sessions.get(sessionHeader)
    if (!entry) {
      sendJson(response, 404, { error: "session_not_found" })
      return true
    }
    entry.lastSeenAt = Date.now()
    if (method === "DELETE") {
      this.sessions.delete(sessionHeader)
      await entry.transport.close().catch(() => undefined)
      await entry.server.close().catch(() => undefined)
      sendJson(response, 200, { closed: true })
      return true
    }
    setRequestAuth(request, verified, context)
    await authContext.run(context, async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await entry.transport.handleRequest(request as any, response)
    })
    return true
  }

  async close(): Promise<void> {
    for (const entry of this.sessions.values()) {
      await entry.transport.close().catch(() => undefined)
      await entry.server.close().catch(() => undefined)
    }
    this.sessions.clear()
  }

  private async createSession(): Promise<SessionEntry> {
    const runtime = this.runtime
    const server = new Server(
      { name: "influence", version: "0.1.1" },
      {
        capabilities: { tools: {} },
        instructions: [
          "Influence is a self-hosted editorial and publishing hub.",
          "Use preview tools and get_post/get_qa before consequential actions.",
          "Approval (QA and publication) and publishing require separate OAuth scopes.",
          "A successful Git push for a blog is not necessarily deployed; poll get_deployment_status or reconcile_deployments.",
          "Long-running generation/render tools return operation IDs; poll get_operation and support cancellation."
        ].join(" ")
      }
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: describeMcpTools(runtime.oauth)
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request, _extra) => {
      const context = authContext.getStore()
      if (!context) {
        return toolError(new DomainError("permission_denied", "Missing OAuth context."))
      }
      try {
        const result = await executeMcpTool(request.params.name, request.params.arguments ?? {}, context, runtime)
        const sanitized = sanitizeToolOutput(result)
        const isObject = sanitized !== null && typeof sanitized === "object" && !Array.isArray(sanitized)
        return {
          content: [{ type: "text", text: JSON.stringify(sanitized, null, 2) }],
          ...(isObject ? { structuredContent: sanitized as Record<string, unknown> } : {})
        }
      } catch (error) {
        return toolError(error)
      }
    })

    let sessionId: string | undefined
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => {
        sessionId = randomUUID()
        return sessionId
      },
      enableJsonResponse: this.jsonResponse,
      onsessioninitialized: (id) => {
        sessionId = id
      },
      onsessionclosed: (id) => {
        this.sessions.delete(id)
      }
    })
    await server.connect(transport)
    const entry: SessionEntry = { server, transport, createdAt: Date.now(), lastSeenAt: Date.now() }
    if (transport.sessionId) this.sessions.set(transport.sessionId, entry)
    // The session id is generated by the transport during the initialize request;
    // register it in the session map as soon as that request completes.
    const originalHandle = transport.handleRequest.bind(transport)
    transport.handleRequest = async (req, res, parsedBody) => {
      await originalHandle(req, res, parsedBody)
      const activeId = transport.sessionId ?? sessionId
      if (activeId && !this.sessions.has(activeId)) this.sessions.set(activeId, entry)
    }
    return entry
  }

  private checkToolScopeChallenge(
    parsed: unknown,
    context: McpToolContext
  ): { requiredScopes: string[]; toolName: string } | undefined {
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    for (const message of messages) {
      if (!message || typeof message !== "object") continue
      const candidate = message as { method?: string; params?: { name?: string } }
      if (candidate.method !== "tools/call") continue
      const name = candidate.params?.name
      if (!name) continue
      const tool = mcpToolByName.get(name)
      if (!tool) continue
      const missing = tool.scopes.filter((scope) => !context.scopes.includes(scope))
      if (missing.length > 0) return { requiredScopes: missing, toolName: name }
    }
    return undefined
  }

  private checkOrigin(request: IncomingMessage): boolean {
    const origin = headerValue(request.headers.origin)
    if (!origin) return true
    const allowed = this.options.allowedOrigins ?? []
    if (allowed.length === 0) return true
    return allowed.includes(origin)
  }

  private checkChatGptVerification(request: IncomingMessage): boolean {
    const expected = this.options.chatGptVerificationToken?.trim()
    if (!expected) return true
    const provided = headerValue(request.headers["x-openai-verification-token"]) ??
      headerValue(request.headers["x-chatgpt-verification-token"])
    return provided === expected
  }
}

function setRequestAuth(
  request: IncomingMessage,
  verified: { token: string; clientId: string; scopes: string[]; expiresAt: number; resource: string },
  context: McpToolContext
): void {
  ;(request as IncomingMessage & { auth?: unknown }).auth = {
    token: verified.token,
    clientId: verified.clientId,
    scopes: verified.scopes,
    expiresAt: verified.expiresAt,
    resource: new URL(verified.resource),
    extra: { subject: context.subject }
  }
}

function sendBearerChallenge(
  response: ServerResponse,
  oauth: OAuthService,
  error: { error: string; description: string } | undefined,
  scope?: string
): void {
  const parts = []
  if (error) {
    parts.push(`error="${error.error}"`)
    parts.push(`error_description="${escapeHeader(error.description)}"`)
  }
  parts.push(`resource_metadata="${oauth.protectedResourceMetadataUrl()}"`)
  if (scope) parts.push(`scope="${scope}"`)
  sendJson(
    response,
    401,
    { error: error?.error ?? "unauthorized", error_description: error?.description ?? "Bearer token required." },
    { "www-authenticate": `Bearer ${parts.join(", ")}` }
  )
}

function sendInsufficientScopeChallenge(
  response: ServerResponse,
  oauth: OAuthService,
  requiredScopes: string[],
  toolName: string,
  requestId: unknown
): void {
  const scope = requiredScopes.join(" ")
  const header = [
    'Bearer error="insufficient_scope"',
    `scope="${scope}"`,
    `resource_metadata="${oauth.protectedResourceMetadataUrl()}"`,
    `error_description="${escapeHeader(`Additional OAuth consent is required for ${toolName}.`)}"`
  ].join(", ")
  sendJson(
    response,
    403,
    {
      jsonrpc: "2.0",
      id: requestId ?? null,
      error: {
        code: -32001,
        message: "Insufficient scope",
        data: {
          error: "insufficient_scope",
          required_scopes: requiredScopes,
          tool: toolName,
          resource_metadata: oauth.protectedResourceMetadataUrl()
        }
      }
    },
    { "www-authenticate": header }
  )
}

function toolError(error: unknown) {
  const domain = toDomainError(error)
  const payload = {
    error: {
      code: domain.code,
      message: redactMessage(domain.message),
      ...(domain.details !== undefined ? { details: sanitizeToolOutput(domain.details) } : {}),
      ...(domain.code === "permission_denied" && domain.details && typeof domain.details === "object"
        ? {}
        : {})
    }
  }
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }]
  }
}

function sanitizeToolOutput(value: unknown, _key = ""): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === "string") return redactMessage(value)
  if (typeof value === "number" || typeof value === "boolean") return value
  if (Array.isArray(value)) return value.map((entry) => sanitizeToolOutput(entry))
  if (typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (/^(?:rawResponse|raw_response|rawOpenaiResponse|authorization)$/i.test(entryKey)) continue
      if (/(?:secret|apiKey|accessToken|refreshToken|clientSecret|password)$/i.test(entryKey)) continue
      if (/base64$/i.test(entryKey)) continue
      if (/^raw.*Path$/i.test(entryKey)) continue
      result[entryKey] = sanitizeToolOutput(entryValue, entryKey)
    }
    return result
  }
  return undefined
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  })
  response.end(JSON.stringify(value))
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > maxBytes) return undefined
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value
}

function extractRequestId(parsed: unknown): unknown {
  const message = Array.isArray(parsed) ? parsed[0] : parsed
  if (message && typeof message === "object" && "id" in message) {
    return (message as { id?: unknown }).id
  }
  return null
}

function isInitializeRequest(parsed: unknown): boolean {
  const message = Array.isArray(parsed) ? parsed[0] : parsed
  return Boolean(
    message &&
    typeof message === "object" &&
    (message as { method?: string }).method === "initialize"
  )
}

function escapeHeader(value: string): string {
  return value.replace(/["\\\r\n]/g, "'").slice(0, 300)
}

export function buildMcpHttpService(
  options: {
    app: McpRuntime["app"]
    operations: OperationManager
    audit: AuditLog
    oauth: OAuthService
    env?: Record<string, string | undefined>
    maxBodyBytes?: number
    allowedOrigins?: string[]
    chatGptVerificationToken?: string
    enableJsonResponse?: boolean
  }
): McpHttpService {
  const runtime: McpRuntime = {
    app: options.app,
    operations: options.operations,
    audit: options.audit,
    oauth: options.oauth,
    env: options.env
  }
  return new McpHttpService(runtime, {
    maxBodyBytes: options.maxBodyBytes,
    allowedOrigins: options.allowedOrigins,
    chatGptVerificationToken: options.chatGptVerificationToken,
    enableJsonResponse: options.enableJsonResponse
  })
}

export { authContext }

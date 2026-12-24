import { readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { loadRuntimeConfig, type RuntimeConfig } from "../../config/runtime-config.js"
import { createApplicationService, createDefaultApplicationDependencies } from "../app/dependencies.js"
import type { ApplicationServiceDependencies } from "../app/application-service.js"
import { OperationManager } from "../app/operation-manager.js"
import { AuditLog } from "../audit/audit-log.js"
import { OAuthService } from "../oauth/oauth-service.js"
import { buildMcpHttpService } from "./mcp-http.js"
import type { McpHttpService } from "./mcp-http.js"

export interface McpRuntimeBundle {
  app: ReturnType<typeof createApplicationService>
  operations: OperationManager
  audit: AuditLog
  oauth: OAuthService
  mcpService: McpHttpService
}

export interface CreateMcpRuntimeOptions {
  runtimeConfig?: RuntimeConfig
  overrides?: Partial<ApplicationServiceDependencies>
  baseUrl?: string
  passkeyDataDir?: string
  passkeySessionSecret?: string | Buffer
  fetchImpl?: typeof fetch
  now?: () => Date
}

export async function createMcpRuntimeBundle(
  options: CreateMcpRuntimeOptions = {}
): Promise<McpRuntimeBundle | undefined> {
  const runtimeConfig = options.runtimeConfig ?? loadRuntimeConfig()
  if (runtimeConfig.mcpEnabled !== true) return undefined
  const baseUrl = (options.baseUrl ?? runtimeConfig.mcpBaseUrl ?? runtimeConfig.publicBaseUrl ?? "").trim()
  if (!baseUrl) {
    throw new Error("MCP_BASE_URL (or PUBLIC_BASE_URL) is required when MCP_ENABLED=true.")
  }
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    throw new Error("MCP_BASE_URL must be a valid absolute URL.")
  }
  const localhostAllowed = runtimeConfig.mcpAllowPrivateMetadataUrls === true
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && localhostAllowed && ["localhost", "127.0.0.1"].includes(parsed.hostname))) {
    throw new Error("MCP_BASE_URL must use HTTPS (http is allowed only for localhost development).")
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error("MCP_BASE_URL must be an origin without a path prefix; the canonical MCP URL is <origin>/mcp.")
  }
  const stateDir = resolve(runtimeConfig.stateDir ?? dirname(resolve(runtimeConfig.tokenStorePath ?? "../influence-runtime/tokens.json")))
  const passkeyDataDir = options.passkeyDataDir ?? (runtimeConfig.passkeyDataDir?.trim() || process.env.PASSKEY_DATA_DIR?.trim() || join(stateDir, "passkey"))
  let passkeySessionSecret = options.passkeySessionSecret
  if (!passkeySessionSecret) {
    try {
      passkeySessionSecret = await readFile(join(passkeyDataDir, "session-secret"))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Passkey session secret is required for MCP/OAuth owner consent (looked in ${join(passkeyDataDir, "session-secret")}): ${detail}`)
    }
  }
  const app = createApplicationService(runtimeConfig, options.overrides)
  const operations = new OperationManager(stateDir)
  await operations.recoverInterrupted()
  const audit = new AuditLog(stateDir)
  const oauth = new OAuthService({
    stateDir,
    baseUrl: parsed.origin,
    allowDynamicClientRegistration: runtimeConfig.mcpAllowDynamicClientRegistration,
    allowCimd: runtimeConfig.mcpAllowCimd,
    allowPrivateMetadataUrls: runtimeConfig.mcpAllowPrivateMetadataUrls,
    allowedRedirectOrigins: runtimeConfig.mcpAllowedRedirectOrigins,
    passkeySessionSecret,
    ownerSubject: runtimeConfig.mcpOwnerSubject,
    accessTokenTtlSeconds: runtimeConfig.mcpTokenTtlSeconds,
    refreshTokenTtlSeconds: runtimeConfig.mcpRefreshTtlSeconds,
    authCodeTtlSeconds: runtimeConfig.mcpAuthCodeTtlSeconds,
    fetchImpl: options.fetchImpl,
    now: options.now
  })
  const mcpService = buildMcpHttpService({
    app,
    operations,
    audit,
    oauth,
    env: process.env,
    allowedOrigins: runtimeConfig.mcpAllowedOrigins,
    chatGptVerificationToken: runtimeConfig.mcpRequiredChatGptVerificationToken,
    enableJsonResponse: true
  })
  return { app, operations, audit, oauth, mcpService }
}

export function createDefaultMcpRuntime(
  runtimeConfig?: RuntimeConfig
): Promise<McpRuntimeBundle | undefined> {
  return createMcpRuntimeBundle({ runtimeConfig })
}

export function createBucketStateDir(runtimeConfig: RuntimeConfig): string {
  return resolve(runtimeConfig.stateDir ?? dirname(resolve(runtimeConfig.tokenStorePath ?? "../influence-runtime/tokens.json")))
}

export { createDefaultApplicationDependencies }

import { dirname, join, resolve } from "node:path"
import { config as loadDotEnv } from "dotenv"

loadDotEnv({ quiet: true })
loadDotEnv({ path: "config/.env", override: false, quiet: true })

/**
 * Runtime configuration used by the CLI, review server, MCP server, and workers.
 */
export interface RuntimeConfig {
  brandName?: string
  brandWebsite?: string
  calendarPath: string
  ffmpegBinary: string
  fluxApiBaseUrl: string
  fluxApiGeneratePath: string
  fluxApiKey: string
  fluxModel: string
  imageCredits?: string
  openAiApiKey: string
  openAiModel: string
  outputDir: string
  publicationDefaultTime: string
  publicationPlatforms: string
  publicationTimezone: string
  webhookSecret?: string
  webhookUrl?: string
  publicBaseUrl?: string
  reelSubtitleFontName: string
  reelSubtitleFontsDir: string
  sourceMark?: string
  tokenStorePath?: string
  /** Runtime directory outside content/deploy trees for OAuth, operations, audit, and blog state. */
  stateDir?: string
  /** MCP server is optional and disabled by default. */
  mcpEnabled?: boolean
  mcpBaseUrl?: string
  mcpAllowedOrigins?: string[]
  mcpOAuthEnabled?: boolean
  mcpOwnerSubject?: string
  mcpOwnerPassword?: string
  mcpConsentSecret?: string
  mcpAllowPrivateMetadataUrls?: boolean
  mcpTokenTtlSeconds?: number
  mcpRefreshTtlSeconds?: number
  mcpAuthCodeTtlSeconds?: number
  mcpAllowedRedirectOrigins?: string[]
  mcpAllowDynamicClientRegistration?: boolean
  mcpAllowCimd?: boolean
  mcpRequiredChatGptVerificationToken?: string
  /** Optional review API Basic Auth protection. */
  reviewBasicAuthUser?: string
  reviewBasicAuthPassword?: string
  /** Optional HMAC secret for signed public asset URLs. */
  assetUrlSecret?: string
  rateLimitWindowMs?: number
  rateLimitMaxRequests?: number
  uploadMaxBytes?: number
  blogEnabled?: boolean
}

/**
 * Loads runtime configuration from environment variables with project defaults.
 *
 * @returns Resolved runtime configuration.
 */
export function loadRuntimeConfig(): RuntimeConfig {
  const tokenStorePath = readEnv("TOKEN_STORE_PATH", "../influence-runtime/tokens.json")
  const stateDir = readEnv(
    "INFLUENCE_STATE_DIR",
    resolve(dirname(resolve(tokenStorePath)))
  )
  const mcpBaseUrl = readEnv("MCP_BASE_URL", readEnv("PUBLIC_BASE_URL", ""))
  const mcpEnabled = readBoolean("MCP_ENABLED", false)
  return {
    brandName: readEnv("BRAND_NAME", "Influence"),
    brandWebsite: readEnv("BRAND_WEBSITE", ""),
    calendarPath: readEnv("CONTENT_CALENDAR_PATH", "content/content-plan.json"),
    ffmpegBinary: readEnv("FFMPEG_BIN", "ffmpeg"),
    fluxApiBaseUrl: readEnv("FLUX_API_BASE_URL", ""),
    fluxApiGeneratePath: readEnv("FLUX_API_GENERATE_PATH", "/v1"),
    fluxApiKey: readEnv("FLUX_API_KEY", ""),
    fluxModel: readEnv("FLUX_MODEL", "flux"),
    imageCredits: readEnv("IMAGE_CREDITS", ""),
    openAiApiKey: readEnv("OPENAI_API_KEY", ""),
    openAiModel: readEnv("OPENAI_MODEL", "gpt-5.6"),
    outputDir: readEnv("OUTPUT_DIR", "content"),
    publicationDefaultTime: readEnv("PUBLICATION_DEFAULT_TIME", "07:00"),
    publicationPlatforms: readEnv("PUBLICATION_PLATFORMS", "facebook,instagram,mastodon"),
    publicationTimezone: readEnv("PUBLICATION_TIMEZONE", readEnv("TZ", "Europe/Berlin")),
    webhookSecret: readEnv("WEBHOOK_SECRET", ""),
    webhookUrl: readEnv("WEBHOOK_URL", ""),
    publicBaseUrl: readEnv("PUBLIC_BASE_URL", ""),
    reelSubtitleFontName: readEnv("REEL_SUBTITLE_FONT_NAME", "Atkinson Hyperlegible Next"),
    reelSubtitleFontsDir: readEnv("REEL_SUBTITLE_FONTS_DIR", ""),
    sourceMark: readEnv("SOURCE_MARK", ""),
    tokenStorePath,
    stateDir,
    mcpEnabled,
    mcpBaseUrl: mcpBaseUrl || undefined,
    mcpAllowedOrigins: readList("MCP_ALLOWED_ORIGINS"),
    mcpOAuthEnabled: readBoolean("MCP_OAUTH_ENABLED", true),
    mcpOwnerSubject: readEnv("MCP_OWNER_SUBJECT", "influence-owner"),
    mcpOwnerPassword: readEnv("MCP_OWNER_PASSWORD", ""),
    mcpConsentSecret: readEnv("MCP_CONSENT_SECRET", ""),
    mcpAllowPrivateMetadataUrls: readBoolean("MCP_ALLOW_PRIVATE_METADATA_URLS", false),
    mcpTokenTtlSeconds: readPositiveInt("MCP_TOKEN_TTL_SECONDS", 3600),
    mcpRefreshTtlSeconds: readPositiveInt("MCP_REFRESH_TTL_SECONDS", 60 * 60 * 24 * 30),
    mcpAuthCodeTtlSeconds: readPositiveInt("MCP_AUTH_CODE_TTL_SECONDS", 300),
    mcpAllowedRedirectOrigins: readList("MCP_ALLOWED_REDIRECT_ORIGINS"),
    mcpAllowDynamicClientRegistration: readBoolean("MCP_ALLOW_DCR", true),
    mcpAllowCimd: readBoolean("MCP_ALLOW_CIMD", true),
    mcpRequiredChatGptVerificationToken: readEnv("MCP_CHATGPT_VERIFICATION_TOKEN", ""),
    reviewBasicAuthUser: readEnv("REVIEW_BASIC_AUTH_USER", ""),
    reviewBasicAuthPassword: readEnv("REVIEW_BASIC_AUTH_PASSWORD", ""),
    assetUrlSecret: readEnv("ASSET_URL_SECRET", ""),
    rateLimitWindowMs: readPositiveInt("RATE_LIMIT_WINDOW_MS", 60_000),
    rateLimitMaxRequests: readPositiveInt("RATE_LIMIT_MAX_REQUESTS", 300),
    uploadMaxBytes: readPositiveInt("UPLOAD_MAX_BYTES", 25 * 1024 * 1024),
    blogEnabled: readBoolean("BLOG_ENABLED", false)
  }
}

function readEnv(name: string, fallback: string): string {
  const value = process.env[name]?.trim()
  return value && value.length > 0 ? value : fallback
}

function readBoolean(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  if (!value) return fallback
  return ["1", "true", "yes", "on"].includes(value) ? true : ["0", "false", "no", "off"].includes(value) ? false : fallback
}

function readList(name: string): string[] {
  return readEnv(name, "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

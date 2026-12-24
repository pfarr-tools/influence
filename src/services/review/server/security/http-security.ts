import { createHmac, timingSafeEqual } from "node:crypto"

import type { RuntimeConfig } from "../../../../config/runtime-config.js"

const rateWindows = new Map<string, { count: number; resetAt: number }>()

export function checkRateLimit(
  request: { headers?: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } },
  runtimeConfig: RuntimeConfig
): { allowed: boolean; retryAfterSeconds?: number } {
  const windowMs = runtimeConfig.rateLimitWindowMs ?? 60_000
  const max = runtimeConfig.rateLimitMaxRequests ?? 300
  const forwarded = header(request, "x-forwarded-for")?.split(",")[0]?.trim()
  const key = forwarded || request.socket?.remoteAddress || "unknown"
  const now = Date.now()
  const current = rateWindows.get(key)
  if (!current || current.resetAt <= now) {
    rateWindows.set(key, { count: 1, resetAt: now + windowMs })
    return { allowed: true }
  }
  current.count++
  if (current.count > max) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) }
  }
  return { allowed: true }
}

export function resetRateLimitForTests(): void {
  rateWindows.clear()
}

export function isBasicAuthConfigured(runtimeConfig: RuntimeConfig): boolean {
  return Boolean(runtimeConfig.reviewBasicAuthUser && runtimeConfig.reviewBasicAuthPassword)
}

export function hasValidBasicAuth(
  request: { headers?: Record<string, string | string[] | undefined> },
  runtimeConfig: RuntimeConfig
): boolean {
  const user = runtimeConfig.reviewBasicAuthUser
  const password = runtimeConfig.reviewBasicAuthPassword
  if (!user || !password) return true
  const authorization = header(request, "authorization")
  if (!authorization || !authorization.toLowerCase().startsWith("basic ")) return false
  try {
    const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString("utf8")
    const separator = decoded.indexOf(":")
    if (separator < 0) return false
    const providedUser = decoded.slice(0, separator)
    const providedPassword = decoded.slice(separator + 1)
    return safeCompare(providedUser, user) && safeCompare(providedPassword, password)
  } catch {
    return false
  }
}

export function signAssetPath(relativePath: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(relativePath.replace(/^\/+/, ""))
    .digest("base64url")
}

export function verifyAssetSignature(relativePath: string, signature: string | null, secret: string | undefined): boolean {
  if (!secret) return true
  if (!signature) return false
  const expected = signAssetPath(relativePath, secret)
  return safeCompare(signature, expected)
}

export function buildSignedAssetHref(href: string, secret: string | undefined): string {
  if (!secret) return href
  const [pathPart, queryPart] = href.split("?")
  const relative = pathPart!.replace(/^\/+/, "")
  const params = new URLSearchParams(queryPart ?? "")
  params.set("sig", signAssetPath(relative, secret))
  return `${pathPart}?${params.toString()}`
}

export function validateAssetRelativePath(rawPath: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return null
  }
  if (!decoded || decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/")) return null
  const segments = decoded.split("/")
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return null
  if (segments.length < 3) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(segments[0]!)) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(segments[1]!)) return null
  const extension = segments.at(-1)!.split(".").pop()?.toLowerCase() ?? ""
  if (!["png", "jpg", "jpeg", "webp", "gif", "mp4", "mp3", "m4a", "wav", "ogg", "webm", "pdf"].includes(extension)) {
    return null
  }
  return segments.map(encodeURIComponent).join("/")
}

function safeCompare(left: string, right: string): boolean {
  const leftDigest = createHmac("sha256", "compare").update(left).digest()
  const rightDigest = createHmac("sha256", "compare").update(right).digest()
  return timingSafeEqual(leftDigest, rightDigest)
}

function header(
  request: { headers?: Record<string, string | string[] | undefined> },
  name: string
): string | undefined {
  const value = request.headers?.[name] ?? request.headers?.[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

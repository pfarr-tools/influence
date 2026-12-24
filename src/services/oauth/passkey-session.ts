import { createHmac, timingSafeEqual } from "node:crypto"

export const passkeySessionCookieName = "influence_session"

export interface PasskeySessionVerification {
  valid: boolean
  expiresAt?: number
}

/**
 * Verifies the HMAC-signed session cookie issued by the Influence passkey
 * gateway. The signing secret is shared through the runtime store, never
 * through source code or content artifacts.
 */
export function verifyPasskeySessionCookie(
  cookieHeader: string | undefined,
  secret: string | Buffer,
  nowMs = Date.now()
): PasskeySessionVerification {
  if (!cookieHeader) return { valid: false }
  const value = parseCookie(cookieHeader, passkeySessionCookieName)
  if (!value) return { valid: false }
  const separator = value.lastIndexOf(".")
  if (separator <= 0) return { valid: false }
  const body = value.slice(0, separator)
  const signature = value.slice(separator + 1)
  const expected = createHmac("sha256", secret).update(body).digest()
  let received: Buffer
  try {
    received = Buffer.from(signature, "base64url")
  } catch {
    return { valid: false }
  }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return { valid: false }
  }
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { exp?: unknown }
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowMs) {
      return { valid: false }
    }
    return { valid: true, expiresAt: payload.exp }
  } catch {
    return { valid: false }
  }
}

export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined
  return parseCookie(cookieHeader, name)
}

function parseCookie(cookieHeader: string, name: string): string | undefined {
  const prefix = `${name}=`
  for (const entry of cookieHeader.split(";")) {
    const trimmed = entry.trim()
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length)
  }
  return undefined
}

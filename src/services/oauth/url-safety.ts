import { lookup } from "node:dns/promises"
import { isIP } from "node:net"

export interface UrlSafetyOptions {
  allowPrivate?: boolean
  allowedOrigins?: string[]
  requireHttps?: boolean
}

/** Validates redirect URIs and metadata URLs against scheme, credential, and SSRF rules. */
export async function assertSafeHttpUrl(
  value: string,
  options: UrlSafetyOptions = {}
): Promise<URL> {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Invalid URL: ${value}`)
  }
  if (url.username || url.password) throw new Error("URLs must not contain credentials.")
  if (url.hash) throw new Error("URLs must not contain fragments.")
  if (options.requireHttps !== false) {
    const isLocalhost = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"
    if (url.protocol !== "https:" && !(options.allowPrivate && isLocalhost && url.protocol === "http:")) {
      throw new Error("Only https URLs are allowed.")
    }
  }
  if (options.allowedOrigins && options.allowedOrigins.length > 0) {
    if (!options.allowedOrigins.includes(url.origin)) {
      throw new Error(`Origin ${url.origin} is not in the allowed origins list.`)
    }
  }
  if (!options.allowPrivate) {
    await assertPublicHostname(url.hostname)
  }
  return url
}

export function validateRedirectUri(value: string, allowHttpLocalhost = false): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("redirect_uri must be an absolute URL.")
  }
  if (url.username || url.password) throw new Error("redirect_uri must not contain credentials.")
  if (url.hash) throw new Error("redirect_uri must not contain a fragment.")
  if (url.protocol === "https:") {
    // exact URI is later matched; no further restriction
    return value
  }
  if (
    allowHttpLocalhost &&
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  ) {
    return value
  }
  throw new Error("redirect_uri must use https (or http://localhost in development).")
}

export async function assertPublicHostname(hostname: string): Promise<void> {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (!bare) throw new Error("Hostname is empty.")
  if (bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local") || bare.endsWith(".internal")) {
    throw new Error("Local hostnames are not allowed for metadata retrieval.")
  }
  const addresses: string[] = []
  if (isIP(bare)) {
    addresses.push(bare)
  } else {
    const resolved = await lookup(bare, { all: true, verbatim: true })
    for (const entry of resolved) addresses.push(entry.address)
  }
  if (addresses.length === 0) throw new Error("Hostname did not resolve.")
  for (const address of addresses) {
    if (isPrivateIp(address)) {
      throw new Error("Metadata URL resolves to a private or loopback address.")
    }
  }
}

export function isPrivateIp(address: string): boolean {
  const normalized = address.replace(/^\[|\]$/g, "").toLowerCase()
  if (normalized.includes(":")) {
    if (normalized === "::" || normalized === "::1") return true
    if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) return true
    if (normalized.startsWith("::ffff:")) return isPrivateIp(normalized.slice("::ffff:".length))
    return false
  }
  const parts = normalized.split(".").map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b] = parts as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

/** Fetches a CIMD metadata document with manual redirects and SSRF checks. */
export async function fetchSafeMetadata(
  url: string,
  options: UrlSafetyOptions & { fetchImpl?: typeof fetch; maxBytes?: number; timeoutMs?: number } = {}
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch
  const maxBytes = options.maxBytes ?? 64 * 1024
  let current = await assertSafeHttpUrl(url, options)
  for (let hop = 0; hop <= 3; hop += 1) {
    const response = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000)
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location")
      if (!location || hop === 3) throw new Error("Metadata redirect limit exceeded.")
      const next = new URL(location, current).toString()
      current = await assertSafeHttpUrl(next, options)
      continue
    }
    if (!response.ok) throw new Error(`Metadata request failed with HTTP ${response.status}.`)
    const contentType = response.headers.get("content-type") ?? ""
    if (!contentType.includes("json")) throw new Error("Metadata response must be application/json.")
    const text = await response.text()
    if (Buffer.byteLength(text) > maxBytes) throw new Error("Metadata response is too large.")
    try { return JSON.parse(text) } catch { throw new Error("Metadata response is not valid JSON.") }
  }
  throw new Error("Metadata retrieval failed.")
}

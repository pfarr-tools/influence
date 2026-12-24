import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { loadRuntimeConfig } from "../src/config/runtime-config.js"
import { loadCalendarFromFile } from "../src/services/calendar/calendar-service.js"
import { handleReviewRequest } from "../src/services/review/server/routes/review-routes.js"
import { resetRateLimitForTests, signAssetPath } from "../src/services/review/server/security/http-security.js"

const fixturePath = join(process.cwd(), "tests/fixtures/content-plan.json")

function mockResponse() {
  return {
    body: "",
    headers: {} as Record<string, string>,
    statusCode: 200,
    writableEnded: false,
    headersSent: false,
    end(chunk?: string) { this.body = chunk ?? ""; this.writableEnded = true; return this },
    writeHead(statusCode: number, headers: Record<string, string>) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; return this }
  }
}

describe("review server security boundaries", () => {
  let tempDir: string
  let calendar: Awaited<ReturnType<typeof loadCalendarFromFile>>

  beforeEach(async () => {
    resetRateLimitForTests()
    tempDir = await mkdtemp(join(tmpdir(), "influence-review-security-"))
    calendar = await loadCalendarFromFile(fixturePath)
    await mkdir(join(tempDir, "2026-08-10", "post-0001", "assets"), { recursive: true })
    await writeFile(join(tempDir, "2026-08-10", "post-0001", "render.jpg"), "jpeg")
    await writeFile(join(tempDir, "2026-08-10", "post-0001", "assets", "image.webp"), "webp")
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  function dependencies(overrides: Record<string, unknown> = {}) {
    const { runtimeConfig: runtimeOverride, ...rest } = overrides
    return {
      calendar,
      pageRenderClient: { async renderHtmlDocument() { return { overflowRegions: [] } } },
      runtimeConfig: {
        ...loadRuntimeConfig(),
        outputDir: tempDir,
        reviewBasicAuthUser: "",
        reviewBasicAuthPassword: "",
        assetUrlSecret: "",
        rateLimitMaxRequests: 1000,
        ...(runtimeOverride as object ?? {})
      },
      ...rest
    }
  }

  it("restricts file routes to post media paths and rejects traversal and config files", async () => {
    for (const url of [
      "/files/2026-08-10/post-0001/..%2f..%2fconfig%2f.env",
      "/files/%2e%2e%2f%2e%2e%2fconfig%2f.env",
      "/files/2026-08-10/post-0001/..%2fpost-0001%2fcontent.json",
      "/files/2026-08-10/post-0001/content.json",
      "/files/config/.env"
    ]) {
      const response = mockResponse()
      await handleReviewRequest({ method: "GET", url, headers: {} } as never, response as never, dependencies() as never)
      expect(response.statusCode, url).toBe(404)
      expect(response.body).not.toContain("OPENAI")
    }
  })

  it("enforces optional Basic Auth on review routes and signed URLs on public asset routes", async () => {
    const deps = dependencies({
      runtimeConfig: { reviewBasicAuthUser: "editor", reviewBasicAuthPassword: "pw", assetUrlSecret: "asset-secret" },
      mastodonOAuth: { async complete() { return {} }, async begin() { return "" } }
    })
    const unauthorized = mockResponse()
    await handleReviewRequest({ method: "GET", url: "/api/weeks/default", headers: {} } as never, unauthorized as never, deps as never)
    expect(unauthorized.statusCode).toBe(401)
    expect(unauthorized.headers["www-authenticate"]).toContain("Basic")

    const authHeaders = { authorization: `Basic ${Buffer.from("editor:pw").toString("base64")}` }
    const authorized = mockResponse()
    await handleReviewRequest({ method: "GET", url: "/api/weeks/default", headers: authHeaders } as never, authorized as never, deps as never)
    expect(authorized.statusCode).toBe(200)

    // Public callbacks remain reachable for provider OAuth.
    const callback = mockResponse()
    await handleReviewRequest({ method: "GET", url: "/publish/mastodon/oauth/callback?error=denied", headers: {} } as never, callback as never, deps as never)
    expect(callback.statusCode).toBe(400)
    expect(callback.body).toContain("Mastodon-OAuth")

    const unsignedFile = mockResponse()
    await handleReviewRequest({ method: "GET", url: "/files/2026-08-10/post-0001/render.jpg", headers: {} } as never, unsignedFile as never, deps as never)
    expect(unsignedFile.statusCode).toBe(401)

    const relative = "2026-08-10/post-0001/render.jpg"
    const signed = mockResponse()
    await handleReviewRequest({ method: "GET", url: `/files/${relative}?sig=${signAssetPath(relative, "asset-secret")}`, headers: {} } as never, signed as never, deps as never)
    expect(signed.statusCode).toBe(200)
    expect(Buffer.from(signed.body).toString("utf8")).toBe("jpeg")
    expect(signed.headers["x-content-type-options"]).toBe("nosniff")

    const wrongSignature = mockResponse()
    await handleReviewRequest({ method: "GET", url: `/files/${relative}?sig=wrong`, headers: {} } as never, wrongSignature as never, deps as never)
    expect(wrongSignature.statusCode).toBe(401)
  })

  it("rate-limits excessive requests and rejects oversized JSON bodies", async () => {
    const limited = dependencies({ runtimeConfig: { rateLimitMaxRequests: 2, rateLimitWindowMs: 60_000 } })
    for (let i = 0; i < 2; i++) {
      const response = mockResponse()
      await handleReviewRequest({ method: "GET", url: "/api/weeks/default", headers: {}, socket: { remoteAddress: "203.0.113.9" } } as never, response as never, limited as never)
      expect(response.statusCode).toBe(200)
    }
    const blocked = mockResponse()
    await handleReviewRequest({ method: "GET", url: "/api/weeks/default", headers: {}, socket: { remoteAddress: "203.0.113.9" } } as never, blocked as never, limited as never)
    expect(blocked.statusCode).toBe(429)
    expect(blocked.headers["retry-after"]).toBeTruthy()

    const largeBody = mockResponse()
    await handleReviewRequest({
      method: "PUT",
      url: "/api/plan/json",
      headers: { "content-type": "application/json", "content-length": String(3 * 1024 * 1024) },
      async *[Symbol.asyncIterator]() { yield Buffer.alloc(3 * 1024 * 1024, 97) }
    } as never, largeBody as never, dependencies() as never)
    expect(largeBody.statusCode).toBe(413)
  })
})

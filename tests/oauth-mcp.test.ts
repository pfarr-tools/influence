/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, createHmac, randomBytes } from "node:crypto"
import { mkdtemp, rm, cp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer as createNetServer } from "node:net"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { loadRuntimeConfig, type RuntimeConfig } from "../src/config/runtime-config.js"
import { createMcpRuntimeBundle, type McpRuntimeBundle } from "../src/services/mcp/runtime.js"
import { createMcpStandaloneServer } from "../src/services/mcp/standalone-server.js"
import { OAuthService } from "../src/services/oauth/oauth-service.js"
import { mcpTools } from "../src/services/mcp/tool-registry.js"

const fixturePath = join(process.cwd(), "tests/fixtures/content-plan.json")

function pkce() {
  const verifier = randomBytes(48).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  return { verifier, challenge }
}

function passkeyCookie(secret: Buffer, exp = Date.now() + 3_600_000): string {
  const body = Buffer.from(JSON.stringify({ exp })).toString("base64url")
  const signature = createHmac("sha256", secret).update(body).digest("base64url")
  return `influence_session=${body}.${signature}`
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port
      server.close(() => resolve(port))
    })
    server.on("error", reject)
  })
}

describe("OAuth 2.1 + MCP Streamable HTTP", () => {
  let tempDir: string
  let server: ReturnType<typeof createMcpStandaloneServer>
  let bundle: McpRuntimeBundle
  let base: string
  let passkeySecret: Buffer

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "influence-mcp-test-"))
    const calendarPath = join(tempDir, "content-plan.json")
    await cp(fixturePath, calendarPath)
    const port = await freePort()
    base = `http://127.0.0.1:${port}`
    passkeySecret = randomBytes(32)
    const passkeyDir = join(tempDir, "passkey")
    await mkdir(passkeyDir, { recursive: true })
    await writeFile(join(passkeyDir, "session-secret"), passkeySecret, { mode: 0o600 })
    const runtimeConfig: RuntimeConfig = {
      ...loadRuntimeConfig(),
      calendarPath,
      outputDir: join(tempDir, "content"),
      stateDir: join(tempDir, "state"),
      tokenStorePath: join(tempDir, "runtime/tokens.json"),
      publicBaseUrl: base,
      mcpEnabled: true,
      mcpBaseUrl: base,
      mcpOwnerSubject: "owner-christoph",
      passkeyDataDir: join(tempDir, "passkey"),
      mcpAllowPrivateMetadataUrls: true,
      reviewBasicAuthUser: "",
      reviewBasicAuthPassword: "",
      assetUrlSecret: "",
      rateLimitMaxRequests: 10_000,
      blogEnabled: false
    }
    bundle = (await createMcpRuntimeBundle({
      runtimeConfig,
      overrides: {
        adapters: new Map(),
        imageClient: undefined,
        modelClient: undefined,
        chatModelClient: undefined,
        prayerCycleSourceClient: undefined,
        pageRenderClient: { async renderHtmlDocument() { return { overflowRegions: [] } } }
      }
    }))!
    server = createMcpStandaloneServer(bundle)
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve))
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await bundle.mcpService.close()
    await rm(tempDir, { recursive: true, force: true })
  })

  async function register(scope?: string) {
    const response = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT Test",
        redirect_uris: ["https://chatgpt.example/callback"],
        token_endpoint_auth_method: "none",
        ...(scope ? { scope } : {})
      })
    })
    expect(response.status).toBe(201)
    return await response.json() as { client_id: string }
  }

  async function authorizeCode(clientId: string, scope?: string, challenge?: string, state = "state-123", pair = pkce()) {
    const pkcePair = pair
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://chatgpt.example/callback",
      code_challenge: challenge ?? pkcePair.challenge,
      code_challenge_method: "S256",
      state,
      resource: `${base}/mcp`
    })
    if (scope !== undefined) params.set("scope", scope)
    const cookie = passkeyCookie(passkeySecret)
    const unauthenticated = await fetch(`${base}/oauth/authorize?${params}`, { redirect: "manual" })
    expect(unauthenticated.status).toBe(302)
    expect(unauthenticated.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent(`/oauth/authorize?${params}`)}`)
    const getResponse = await fetch(`${base}/oauth/authorize?${params}`, { headers: { cookie } })
    expect(getResponse.status).toBe(200)
    const html = await getResponse.text()
    expect(html).toContain("ChatGPT Test")
    expect(html).not.toContain("owner_password")
    expect(html).not.toContain("type=\"password\"")
    const consentToken = html.match(/name="consent_token" value="([^"]+)"/)?.[1]
    expect(consentToken).toBeTruthy()
    const form = new URLSearchParams(params)
    form.set("consent_token", consentToken!)
    form.set("decision", "approve")
    const postResponse = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: form,
      redirect: "manual"
    })
    expect(postResponse.status).toBe(302)
    const location = new URL(postResponse.headers.get("location")!)
    expect(location.origin + location.pathname).toBe("https://chatgpt.example/callback")
    expect(location.searchParams.get("state")).toBe(state)
    expect(location.searchParams.get("iss")).toBe(base)
    return { code: location.searchParams.get("code")!, verifier: pkcePair.verifier }
  }

  async function exchange(clientId: string, code: string, verifier: string, resource = `${base}/mcp`, redirectUri = "https://chatgpt.example/callback") {
    const response = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource
      })
    })
    return { response, body: await response.json() as Record<string, any> }
  }

  async function mcpRequest(token: string, sessionId: string | undefined, method: string, params?: unknown, id = 1) {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(sessionId ? { "mcp-session-id": sessionId } : {})
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })
    })
    return response
  }

  it("redirects OAuth authorization to passkey login and rejects expired passkey cookies", async () => {
    const client = await register("influence.read")
    const pair = pkce()
    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.example/callback",
      code_challenge: pair.challenge,
      code_challenge_method: "S256",
      state: "state-123",
      resource: `${base}/mcp`
    })
    const noSession = await fetch(`${base}/oauth/authorize?${params}`, { redirect: "manual" })
    expect(noSession.status).toBe(302)
    expect(noSession.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent(`/oauth/authorize?${params}`)}`)
    const expired = await fetch(`${base}/oauth/authorize?${params}`, {
      headers: { cookie: passkeyCookie(passkeySecret, Date.now() - 1000) },
      redirect: "manual"
    })
    expect(expired.status).toBe(302)
    const tampered = await fetch(`${base}/oauth/authorize?${params}`, {
      headers: { cookie: passkeyCookie(passkeySecret).replace(/\.[^.]+$/, ".tampered") },
      redirect: "manual"
    })
    expect(tampered.status).toBe(302)
    const form = new URLSearchParams(params)
    form.set("decision", "approve")
    const postWithoutSession = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      redirect: "manual"
    })
    expect(postWithoutSession.status).toBe(302)
    expect(postWithoutSession.headers.get("location")).toContain("/auth/login?next=")
    const cookie = passkeyCookie(passkeySecret)
    const get = await fetch(`${base}/oauth/authorize?${params}`, { headers: { cookie } })
    const html = await get.text()
    const tokenMatch = html.match(/name="consent_token" value="([^"]+)"/)
    expect(tokenMatch).toBeTruthy()
    const token = tokenMatch?.[1] ?? ""
    const missingToken = new URLSearchParams(params)
    missingToken.set("decision", "approve")
    const rejected = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: "https://chatgpt.example" },
      body: missingToken
    })
    expect(rejected.status).toBe(403)
    expect(await rejected.text()).toContain("consent token")
    const tamperedForm = new URLSearchParams(params)
    tamperedForm.set("consent_token", `${token}tampered`)
    tamperedForm.set("decision", "approve")
    const rejectedTampered = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: tamperedForm
    })
    expect(rejectedTampered.status).toBe(403)
  })

  it("publishes RFC 9728 and RFC 8414 metadata and challenges missing/invalid tokens", async () => {
    const resourceMetaPath = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
    expect(resourceMetaPath.status).toBe(200)
    const resourceMeta = await resourceMetaPath.json() as Record<string, any>
    expect(resourceMeta.resource).toBe(`${base}/mcp`)
    expect(resourceMeta.authorization_servers).toEqual([base])
    expect(resourceMeta.scopes_supported).toContain("influence.publish")
    const resourceMetaRoot = await fetch(`${base}/.well-known/oauth-protected-resource`)
    expect((await resourceMetaRoot.json() as any).resource).toBe(`${base}/mcp`)

    const asMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, any>
    expect(asMeta.issuer).toBe(base)
    expect(asMeta.authorization_endpoint).toBe(`${base}/oauth/authorize`)
    expect(asMeta.token_endpoint).toBe(`${base}/oauth/token`)
    expect(asMeta.code_challenge_methods_supported).toEqual(["S256"])
    expect(asMeta.grant_types_supported).toEqual(["authorization_code", "refresh_token"])
    expect(asMeta.client_id_metadata_document_supported).toBe(true)
    expect(asMeta.scopes_supported).toEqual(expect.arrayContaining(["influence.read", "influence.content.write", "influence.approve", "influence.publish", "influence.destructive"]))

    const missing = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    })
    expect(missing.status).toBe(401)
    const challenge = missing.headers.get("www-authenticate") ?? ""
    expect(challenge).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`)
    expect(challenge).toContain("scope=\"influence.read influence.content.write influence.media.write influence.approve influence.publish influence.destructive\"")

    const invalid = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer not-a-token",
        accept: "application/json, text/event-stream",
        "content-type": "application/json"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    })
    expect(invalid.status).toBe(401)
    expect(invalid.headers.get("www-authenticate")).toContain('error="invalid_token"')
  })

  it("enforces PKCE, exact redirects, client registration, scopes, refresh rotation and revocation", async () => {
    const badRegistration = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Bad", redirect_uris: ["javascript:alert(1)"] })
    })
    expect(badRegistration.status).toBe(400)
    expect((await badRegistration.json() as any).error).toBe("invalid_redirect_uri")

    const client = await register("influence.read influence.content.write")
    const pkcePair = pkce()
    const badRedirect = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://attacker.example/callback",
      code_challenge: pkcePair.challenge,
      code_challenge_method: "S256"
    })
    const badRedirectResponse = await fetch(`${base}/oauth/authorize?${badRedirect}`)
    expect(badRedirectResponse.status).toBe(400)
    expect(await badRedirectResponse.text()).toContain("redirect_uri")

    const badMethod = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.example/callback",
      code_challenge: pkcePair.challenge,
      code_challenge_method: "plain"
    })
    expect((await fetch(`${base}/oauth/authorize?${badMethod}`)).status).toBe(400)

    const badResource = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.example/callback",
      code_challenge: pkcePair.challenge,
      code_challenge_method: "S256",
      resource: "https://other.example/mcp"
    })
    expect((await fetch(`${base}/oauth/authorize?${badResource}`)).status).toBe(400)

    const { code, verifier } = await authorizeCode(client.client_id, "influence.read influence.content.write", pkcePair.challenge, "state-123", pkcePair)
    // Wrong redirect and wrong verifier fail without consuming the code.
    const wrongRedirect = await exchange(client.client_id, code, verifier, `${base}/mcp`, "https://chatgpt.example/other")
    expect(wrongRedirect.response.status).toBe(400)
    expect(wrongRedirect.body.error).toBe("invalid_grant")
    const wrongVerifier = await exchange(client.client_id, code, "wrong-verifier")
    expect(wrongVerifier.response.status).toBe(400)
    expect(wrongVerifier.body.error).toBe("invalid_grant")
    const ok = await exchange(client.client_id, code, verifier)
    expect(ok.response.status).toBe(200)
    expect(ok.body.token_type).toBe("Bearer")
    expect(ok.body.scope).toBe("influence.read influence.content.write")
    expect(ok.body.refresh_token).toBeTruthy()
    const replay = await exchange(client.client_id, code, verifier)
    expect(replay.response.status).toBe(400)

    const refreshed = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: ok.body.refresh_token
      })
    })
    expect(refreshed.status).toBe(200)
    const rotated = await refreshed.json() as Record<string, any>
    expect(rotated.refresh_token).not.toBe(ok.body.refresh_token)
    // Reusing the old refresh token revokes the whole family.
    const reuse = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: ok.body.refresh_token
      })
    })
    expect(reuse.status).toBe(400)
    const afterReuse = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rotated.access_token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    })
    expect(afterReuse.status).toBe(401)

    // Fresh grant: revocation immediately invalidates the token.
    const fresh = await authorizeCode(client.client_id, "influence.read")
    const freshToken = await exchange(client.client_id, fresh.code, fresh.verifier)
    const revoke = await fetch(`${base}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, token: freshToken.body.access_token })
    })
    expect(revoke.status).toBe(200)
    const revokedUse = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${freshToken.body.access_token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    })
    expect(revokedUse.status).toBe(401)
  })

  it("discovers all tools, enforces real per-tool scopes, and executes authorized content operations", async () => {
    const client = await register()
    // Omitted scope asks for all supported scopes by default.
    const allGrant = await authorizeCode(client.client_id, undefined)
    const allToken = await exchange(client.client_id, allGrant.code, allGrant.verifier)
    expect(allToken.body.scope).toBe([
      "influence.read",
      "influence.content.write",
      "influence.media.write",
      "influence.approve",
      "influence.publish",
      "influence.destructive"
    ].join(" "))
    // Explicit smaller scope stays possible for read-only clients and step-up tests.
    const readGrant = await authorizeCode(client.client_id, "influence.read")
    const readToken = await exchange(client.client_id, readGrant.code, readGrant.verifier)
    expect(readToken.body.scope).toBe("influence.read")
    const initResponse = await mcpRequest(readToken.body.access_token, undefined, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" }
    }, 1)
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get("mcp-session-id")!
    expect(sessionId).toBeTruthy()
    const init = await initResponse.json() as any
    expect(init.result.serverInfo.name).toBe("influence")
    expect(init.result.capabilities.tools).toBeDefined()

    const listResponse = await mcpRequest(readToken.body.access_token, sessionId, "tools/list", {}, 2)
    expect(listResponse.status).toBe(200)
    const list = await listResponse.json() as any
    const tools = list.result.tools as Array<Record<string, any>>
    expect(tools.length).toBe(mcpTools.length)
    expect(tools.length).toBeGreaterThan(60)
    const savePlan = tools.find((tool) => tool.name === "save_plan")!
    expect(savePlan._meta["influence/requiredScopes"]).toEqual(["influence.content.write"])
    expect(savePlan._meta["influence/securityDescriptor"].resource).toBe(`${base}/mcp`)
    expect(savePlan._meta.securitySchemes[0]).toEqual({ type: "oauth2", scopes: ["influence.content.write"] })
    expect(savePlan.annotations.readOnlyHint).toBe(false)
    expect(savePlan.inputSchema.type).toBe("object")
    expect(tools.find((tool) => tool.name === "get_post")!.annotations.readOnlyHint).toBe(true)
    expect(tools.find((tool) => tool.name === "delete_post")!.annotations.destructiveHint).toBe(true)

    const readCall = await mcpRequest(readToken.body.access_token, sessionId, "tools/call", {
      name: "list_weeks",
      arguments: { limit: 2 }
    }, 3)
    expect(readCall.status).toBe(200)
    const readResult = await readCall.json() as any
    expect(readResult.result.isError).toBeUndefined()
    expect(readResult.result.structuredContent.total).toBeGreaterThan(20)

    // Write tool remains discoverable but returns an insufficient_scope step-up challenge.
    const denied = await mcpRequest(readToken.body.access_token, sessionId, "tools/call", {
      name: "save_plan",
      arguments: { document: {} }
    }, 4)
    expect(denied.status).toBe(403)
    const www = denied.headers.get("www-authenticate") ?? ""
    expect(www).toContain('error="insufficient_scope"')
    expect(www).toContain('scope="influence.content.write"')
    expect(www).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`)
    const deniedBody = await denied.json() as any
    expect(deniedBody.error.data.required_scopes).toEqual(["influence.content.write"])

    // Step-up consent with write scope.
    const writeGrant = await authorizeCode(client.client_id, "influence.read influence.content.write")
    const writeToken = await exchange(client.client_id, writeGrant.code, writeGrant.verifier)
    expect(writeToken.body.scope).toBe("influence.read influence.content.write")
    const writeInit = await mcpRequest(writeToken.body.access_token, undefined, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" }
    }, 1)
    const writeSession = writeInit.headers.get("mcp-session-id")!
    await writeInit.json()

    const createResponse = await mcpRequest(writeToken.body.access_token, writeSession, "tools/call", {
      name: "create_post_idea",
      arguments: {
        weekDate: "2026-08-10",
        date: "2026-08-11",
        rubric: "Blog",
        title: "Neuer Blogbeitrag",
        blog: true,
        social: false,
        blogExcerpt: "Kurz",
        author: "Redaktion"
      }
    }, 2)
    expect(createResponse.status).toBe(200)
    const created = await createResponse.json() as any
    expect(created.result.isError).toBeUndefined()
    const post = created.result.structuredContent
    expect(post.content.blog.title).toBe("Neuer Blogbeitrag")
    expect(post.content.channels).toEqual({ social: false, blog: true })
    const revision = post.contentRevision

    // External AI can submit edits directly with expected revision protection.
    const updateResponse = await mcpRequest(writeToken.body.access_token, writeSession, "tools/call", {
      name: "update_blog",
      arguments: {
        postId: post.post.postId,
        expectedRevision: revision,
        blog: {
          body: "Ein direkt verfasster Markdown-Artikel.\n\nMit Absatz.",
          categories: ["Gemeinde"]
        }
      }
    }, 3)
    const updated = await updateResponse.json() as any
    expect(updated.result.isError).toBeUndefined()
    expect(updated.result.structuredContent.content.blog.body).toContain("direkt verfasster")
    expect(updated.result.structuredContent.contentRevision).not.toBe(revision)

    // Stale expectedRevision is rejected.
    const staleResponse = await mcpRequest(writeToken.body.access_token, writeSession, "tools/call", {
      name: "update_blog",
      arguments: {
        postId: post.post.postId,
        expectedRevision: revision,
        blog: { title: "Konflikt" }
      }
    }, 4)
    const stale = await staleResponse.json() as any
    expect(stale.result.isError).toBe(true)
    expect(stale.result.content[0].text).toContain("conflict")

    // Audit log records principal/client/tool without secrets or base64 bodies.
    const auditEvents = await bundle.audit.tail(20)
    expect(auditEvents.some((event) => event.operation === "create_post_idea" && event.principal === "owner-christoph")).toBe(true)
    expect(auditEvents.some((event) => event.outcome === "denied" && event.operation === "save_plan")).toBe(true)
    expect(JSON.stringify(auditEvents)).not.toContain("owner-secret")
  })

  it("supports CIMD clients with SSRF guards and rejects mismatched metadata", async () => {
    const metadataUrl = "https://127.0.0.1/client-metadata.json"
    const fetchImpl = (async () => new Response(JSON.stringify({
      client_id: metadataUrl,
      client_name: "CIMD Client",
      redirect_uris: ["https://chatgpt.example/callback"],
      token_endpoint_auth_method: "none"
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch
    const service = new OAuthService({
      stateDir: join(tempDir, "cimd-state"),
      baseUrl: base,
      passkeySessionSecret: passkeySecret,
      allowCimd: true,
      allowPrivateMetadataUrls: true,
      fetchImpl
    })
    const client = await service.resolveClient(metadataUrl)
    expect(client?.client_name).toBe("CIMD Client")
    expect(client?.registration_type).toBe("cimd")

    // OpenAI/ChatGPT SEP-3149 transition metadata: plural supported methods plus legacy private_key_jwt preference.
    const chatGptMetadataUrl = "https://127.0.0.1/chatgpt-client.json"
    const chatGptFetch = (async () => new Response(JSON.stringify({
      client_id: chatGptMetadataUrl,
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      token_endpoint_auth_method: "private_key_jwt"
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch
    const chatGptService = new OAuthService({
      stateDir: join(tempDir, "cimd-state-chatgpt"),
      baseUrl: base,
      passkeySessionSecret: passkeySecret,
      allowCimd: true,
      allowPrivateMetadataUrls: true,
      fetchImpl: chatGptFetch
    })
    const chatGptClient = await chatGptService.resolveClient(chatGptMetadataUrl)
    expect(chatGptClient?.token_endpoint_auth_method).toBe("none")
    expect(chatGptClient?.client_name).toBe("ChatGPT")

    const strictService = new OAuthService({
      stateDir: join(tempDir, "cimd-state-strict"),
      baseUrl: base,
      passkeySessionSecret: passkeySecret,
      allowCimd: true,
      allowPrivateMetadataUrls: false,
      fetchImpl
    })
    await expect(strictService.resolveClient(metadataUrl)).rejects.toMatchObject({ error: "invalid_client" })

    const mismatchFetch = (async () => new Response(JSON.stringify({
      client_id: "https://127.0.0.1/other.json",
      client_name: "Wrong",
      redirect_uris: ["https://chatgpt.example/callback"]
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch
    const mismatchService = new OAuthService({
      stateDir: join(tempDir, "cimd-state-mismatch"),
      baseUrl: base,
      passkeySessionSecret: passkeySecret,
      allowCimd: true,
      allowPrivateMetadataUrls: true,
      fetchImpl: mismatchFetch
    })
    await expect(mismatchService.resolveClient(metadataUrl)).rejects.toMatchObject({ error: "invalid_client" })
  })
})

/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, createHmac, randomBytes } from "node:crypto"
import { mkdtemp, rm, cp, mkdir, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer as createNetServer } from "node:net"

import Ajv from "ajv"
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
  let calendarPath: string
  let contentDir: string
  let server: ReturnType<typeof createMcpStandaloneServer>
  let bundle: McpRuntimeBundle
  let base: string
  let passkeySecret: Buffer

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "influence-mcp-test-"))
    calendarPath = join(tempDir, "content-plan.json")
    contentDir = join(tempDir, "content")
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
      outputDir: contentDir,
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

  let rpcId = 100
  const nextRpcId = () => ++rpcId

  async function obtainToken(scope?: string): Promise<string> {
    const client = await register(scope)
    const grant = await authorizeCode(client.client_id, scope)
    const token = await exchange(client.client_id, grant.code, grant.verifier)
    expect(token.response.status).toBe(200)
    return token.body.access_token as string
  }

  async function openSession(token: string): Promise<string> {
    const initResponse = await mcpRequest(token, undefined, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" }
    }, nextRpcId())
    expect(initResponse.status).toBe(200)
    await initResponse.json()
    const sessionId = initResponse.headers.get("mcp-session-id")
    expect(sessionId).toBeTruthy()
    return sessionId!
  }

  async function listTools(token: string, sessionId: string): Promise<Array<Record<string, any>>> {
    const response = await mcpRequest(token, sessionId, "tools/list", {}, nextRpcId())
    expect(response.status).toBe(200)
    const body = await response.json() as any
    return body.result.tools as Array<Record<string, any>>
  }

  async function callTool(token: string, sessionId: string, name: string, args: unknown) {
    const response = await mcpRequest(token, sessionId, "tools/call", { name, arguments: args }, nextRpcId())
    const body = await response.json() as any
    const result = body.result as Record<string, any> | undefined
    return {
      response,
      body,
      result,
      structured: result?.structuredContent as Record<string, any> | undefined
    }
  }

  function clientValidator(schema: Record<string, any>) {
    const ajv = new Ajv({ allErrors: true, validateSchema: false, unknownFormats: "ignore" })
    return ajv.compile(schema)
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

  it("advertises correct canonical JSON Schemas for plan and content documents over OAuth tools/list", async () => {
    const token = await obtainToken("influence.read")
    const sessionId = await openSession(token)
    const tools = await listTools(token, sessionId)
    const byName = new Map(tools.map((tool) => [tool.name as string, tool]))
    for (const name of ["get_plan", "validate_plan", "save_plan", "update_week_plan", "get_content_json", "save_content_json"]) {
      expect(byName.has(name), `missing ${name}`).toBe(true)
      expect(() => clientValidator(byName.get(name)!.inputSchema)).not.toThrow()
    }

    const validatePlan = byName.get("validate_plan")!
    expect(validatePlan._meta["influence/requiredScopes"]).toEqual(["influence.read"])
    const validateDocument = validatePlan.inputSchema.properties.document
    expect(validateDocument.type).toBe("object")
    expect(validateDocument.properties ?? {}).toEqual({})
    expect(validateDocument.additionalProperties).toEqual({})
    expect(validatePlan.inputSchema.properties.plan.type).toBe("object")

    const savePlan = byName.get("save_plan")!
    expect(savePlan._meta["influence/requiredScopes"]).toEqual(["influence.content.write"])
    const planDocument = savePlan.inputSchema.properties.document
    expect(planDocument.type).toBe("object")
    expect(planDocument.properties.quellen.type).toBe("array")
    expect(planDocument.properties.quellen.items.type).toBe("object")
    expect(planDocument.properties.quellen.items.properties.verwendung.type).toBe("array")
    expect(planDocument.properties.quellen.items.properties.verwendung.items.type).toBe("string")
    expect(planDocument.properties.statuswerte.type).toBe("array")
    expect(planDocument.properties.statuswerte.items.type).toBe("string")
    expect(planDocument.properties.wochen.type).toBe("array")
    const weekSchema = planDocument.properties.wochen.items
    expect(weekSchema.type).toBe("object")
    expect(weekSchema.properties.beitraege.type).toBe("array")
    const postSchema = weekSchema.properties.beitraege.items
    expect(postSchema.type).toBe("object")
    expect(postSchema.properties.plattformen_und_formate.properties.facebook.type).toBe("array")
    expect(postSchema.properties.redaktionsfelder.properties.hashtags.type).toBe("array")
    expect(postSchema.properties.redaktionsfelder.properties.bluesky_text.type).toBe("string")
    expect(postSchema.properties.redaktionsfelder.required).not.toContain("bluesky_text")
    expect(postSchema.properties.blog.properties.seo.properties.no_index.type).toBe("boolean")
    expect(postSchema.properties.channels.properties.social.type).toBe("boolean")
    expect(planDocument.properties.workflow.properties.monatlicher_block.properties.aufgaben.type).toBe("array")

    const updateWeek = byName.get("update_week_plan")!
    expect(updateWeek._meta["influence/requiredScopes"]).toEqual(["influence.content.write"])
    expect(updateWeek.inputSchema.required).toEqual(expect.arrayContaining(["date", "expectedRevision"]))
    expect(updateWeek.inputSchema.properties.postPatches.items.properties.publicationTime.type).toBe("string")
    expect(updateWeek.inputSchema.properties.newIdeas.items.properties.blog.type).toBe("boolean")

    const saveContent = byName.get("save_content_json")!
    expect(saveContent._meta["influence/requiredScopes"]).toEqual(["influence.content.write"])
    const contentDocument = saveContent.inputSchema.properties.document
    expect(contentDocument.type).toBe("object")
    expect(contentDocument.properties.id.type).toBe("string")
    expect(contentDocument.properties.status.type).toBe("string")
    expect(contentDocument.properties.status.enum).toContain("in Arbeit")
    expect(contentDocument.properties.needs_input.type).toBe("boolean")
    expect(contentDocument.properties.editorial_core.properties.tone.type).toBe("array")
    expect(contentDocument.properties.editorial_core.properties.tone.items.type).toBe("string")
    expect(contentDocument.properties.platforms.properties.instagram.properties.carousel.type).toBe("array")
    expect(contentDocument.properties.platforms.properties.instagram.properties.carousel.items.type).toBe("object")
    expect(contentDocument.properties.platforms.properties.instagram.properties.carousel.items.properties.text.type).toBe("string")
    expect(contentDocument.properties.blog.type).toBe("object")
    expect(contentDocument.properties.blog.properties.tags.type).toBe("array")
    expect(contentDocument.properties.blog.properties.tags.items.type).toBe("string")
    expect(contentDocument.properties.blog.properties.media.type).toBe("array")
    expect(contentDocument.properties.blog.properties.media.items.type).toBe("object")
    expect(contentDocument.properties.blog.properties.sources.type).toBe("array")
    expect(contentDocument.properties.blog.properties.sources.items.type).toBe("object")
    expect(contentDocument.properties.blog.properties.site_metadata.type).toBe("object")
    expect(contentDocument.properties.channels.properties.social.type).toBe("boolean")
    expect(contentDocument.properties.channels.properties.blog.type).toBe("boolean")
    expect(contentDocument.required).not.toContain("blog")
    expect(contentDocument.required).not.toContain("channels")
    expect(contentDocument.properties.platforms.required).not.toContain("bluesky")
  })

  it("round-trips a full annual plan through validate_plan and save_plan with revision and malformed-input protection", async () => {
    const token = await obtainToken("influence.read influence.content.write")
    const sessionId = await openSession(token)
    const tools = await listTools(token, sessionId)
    const byName = new Map(tools.map((tool) => [tool.name as string, tool]))
    const validateSavePlanArgs = clientValidator(byName.get("save_plan")!.inputSchema)
    const validateSaveContentArgs = clientValidator(byName.get("save_content_json")!.inputSchema)

    const planCall = await callTool(token, sessionId, "get_plan", {})
    expect(planCall.response.status).toBe(200)
    expect(planCall.result?.isError).toBeUndefined()
    const original = planCall.structured as { document: any; revision: string }
    expect(original.document.wochen).toHaveLength(52)
    expect(original.document.quellen).toBeInstanceOf(Array)
    expect(original.document.meta.umfang.beitraege).toBe(364)
    expect(validateSavePlanArgs({ document: original.document, expectedRevision: original.revision })).toBe(true)

    const validated = await callTool(token, sessionId, "validate_plan", { document: original.document })
    expect(validated.result?.isError).toBeUndefined()
    expect(validated.structured).toMatchObject({ valid: true, errors: [], weeks: 52, posts: 364 })
    const legacyValidated = await callTool(token, sessionId, "validate_plan", { plan: original.document })
    expect(legacyValidated.structured).toMatchObject({ valid: true, errors: [], weeks: 52, posts: 364 })

    const modified = structuredClone(original.document)
    const untouchedWeeks = new Map(modified.wochen.map((week: any) => [week.id, JSON.stringify(week)]))
    const week = modified.wochen.find((entry: any) => entry.id === "2026-2027-W21")
    expect(week).toBeTruthy()
    untouchedWeeks.delete(week.id)
    week.redaktioneller_fokus = "Gott macht Neues möglich"
    const updatedThemes: Record<string, string> = {
      "post-0141": "Mit dem Wochenspruch in die Woche — Weihnachten ist noch nicht vorbei.",
      "post-0142": "Ein Lied, das mich begleitet — Jon Guerra – Love Goes On",
      "post-0143": "Mittwochsserie — Du musst dieses Jahr nichts mehr schaffen.",
      "post-0144": "Jahresrückblick — Und? Ist alles neu geworden? (Offb 21,5)",
      "post-0145": "Jahreslosung 2027 — Du musst nicht wissen, was kommt. (Jes 41,10)",
      "post-0146": "Predigt-Preview — Was Gott uns für dieses Jahr verspricht",
      "post-0147": "Wochenspruch – meditativ — Das Licht bleibt."
    }
    for (const post of week.beitraege) {
      expect(updatedThemes[post.id]).toBeTruthy()
      post.thema = updatedThemes[post.id]
      post.veroeffentlichungszeit = "09:00"
      post.redaktionsfelder.veroeffentlichungszeit = "09:00"
    }
    const post0141 = week.beitraege.find((post: any) => post.id === "post-0141")
    post0141.blog = {
      enabled: true,
      title: "Weihnachten ist noch nicht vorbei",
      slug: "weihnachten-ist-noch-nicht-vorbei",
      tags: ["Weihnachten", "Wochenspruch"],
      media_paths: ["assets/lead.webp"],
      seo: { no_index: true }
    }
    post0141.channels = { social: true, blog: true }
    const template = structuredClone(week.beitraege[0])
    const newIdea = (id: string, datum: string, rubrik: string, thema: string) => ({
      ...structuredClone(template),
      id,
      datum,
      wochentag: new Intl.DateTimeFormat("de-DE", { weekday: "long", timeZone: "UTC" }).format(new Date(`${datum}T00:00:00Z`)),
      rubrik,
      thema,
      konkrete_idee: thema,
      status: "Idee",
      veroeffentlichungszeit: "18:00",
      redaktionsfelder: {
        ...structuredClone(template.redaktionsfelder),
        arbeitstitel: thema,
        veroeffentlichungszeit: "18:00"
      }
    })
    const eveningDec31 = newIdea("post-0365", "2026-12-31", "Abendgebet", "Abendgebet — Was ich zurücklasse. Was ich Gott anvertraue.")
    const eveningJan1 = newIdea("post-0366", "2027-01-01", "Monatsspruch", "Monatsspruch — Gott sprach: Es werde Licht! (Gen 1,3)")
    week.beitraege.splice(week.beitraege.findIndex((post: any) => post.id === "post-0145"), 0, eveningDec31)
    week.beitraege.splice(week.beitraege.findIndex((post: any) => post.id === "post-0146"), 0, eveningJan1)
    modified.meta.umfang.beitraege = 366

    const modifiedValidation = await callTool(token, sessionId, "validate_plan", { document: modified })
    expect(modifiedValidation.structured).toMatchObject({ valid: true, weeks: 52, posts: 366 })
    const saveCall = await callTool(token, sessionId, "save_plan", { document: modified, expectedRevision: original.revision })
    expect(saveCall.result?.isError).toBeUndefined()
    expect(saveCall.structured?.revision).not.toBe(original.revision)
    expect(saveCall.structured?.document.meta.umfang.beitraege).toBe(366)
    const savedRevision = saveCall.structured!.revision as string
    const savedBytes = await readFile(calendarPath, "utf8")

    const reread = await callTool(token, sessionId, "get_plan", {})
    expect(reread.structured?.revision).toBe(savedRevision)
    const rereadDocument = reread.structured!.document
    expect(rereadDocument.meta.umfang.beitraege).toBe(366)
    const rereadWeek = rereadDocument.wochen.find((entry: any) => entry.id === "2026-2027-W21")
    expect(rereadWeek.redaktioneller_fokus).toBe("Gott macht Neues möglich")
    expect(rereadWeek.beitraege.map((post: any) => post.id)).toEqual([
      "post-0141", "post-0142", "post-0143", "post-0144",
      "post-0365", "post-0145", "post-0366", "post-0146", "post-0147"
    ])
    for (const post of rereadWeek.beitraege) {
      if (updatedThemes[post.id]) {
        expect(post.thema).toBe(updatedThemes[post.id])
        expect(post.veroeffentlichungszeit).toBe("09:00")
      }
    }
    const rereadPost0141 = rereadWeek.beitraege.find((post: any) => post.id === "post-0141")
    expect(rereadPost0141.blog).toMatchObject({
      enabled: true,
      title: "Weihnachten ist noch nicht vorbei",
      slug: "weihnachten-ist-noch-nicht-vorbei",
      tags: ["Weihnachten", "Wochenspruch"],
      media_paths: ["assets/lead.webp"],
      seo: { no_index: true }
    })
    expect(rereadPost0141.channels).toEqual({ social: true, blog: true })
    const addedDec31 = rereadWeek.beitraege.find((post: any) => post.id === "post-0365")
    expect(addedDec31).toMatchObject({ rubrik: "Abendgebet", veroeffentlichungszeit: "18:00", status: "Idee" })
    expect(addedDec31.redaktionsfelder.veroeffentlichungszeit).toBe("18:00")
    for (const [id, before] of untouchedWeeks) {
      expect(JSON.stringify(rereadDocument.wochen.find((entry: any) => entry.id === id)), `unchanged week ${id}`).toBe(before)
    }
    await expect(readFile(join(contentDir, "2026-12-31", "post-0365", "content.json"), "utf8")).rejects.toThrow()

    const unscaffoldedPost = await callTool(token, sessionId, "get_post", { postId: "post-0365" })
    expect(unscaffoldedPost.structured).toMatchObject({
      contentExists: false,
      content: null,
      contentRevision: null,
      filesDigest: null
    })
    expect(unscaffoldedPost.structured?.post).toMatchObject({
      postId: "post-0365",
      date: "2026-12-31",
      rubric: "Abendgebet",
      publicationTime: "18:00"
    })
    expect(unscaffoldedPost.structured?.workflow.scaffolded).toBe(false)
    const unscaffoldedStatus = await callTool(token, sessionId, "get_post_status", { postId: "post-0365" })
    expect(unscaffoldedStatus.structured).toMatchObject({ postId: "post-0365", contentExists: false, status: "Idee" })
    const unscaffoldedQa = await callTool(token, sessionId, "get_qa", { postId: "post-0365" })
    expect(unscaffoldedQa.structured).toMatchObject({ postId: "post-0365", available: false })

    const stale = await callTool(token, sessionId, "save_plan", { document: original.document, expectedRevision: original.revision })
    expect(stale.result?.isError).toBe(true)
    expect(stale.result?.content?.[0]?.text).toMatch(/stale|conflict/i)
    expect(await readFile(calendarPath, "utf8")).toBe(savedBytes)

    const malformed = structuredClone(original.document)
    malformed.quellen = {}
    malformed.statuswerte = "Idee"
    malformed.wochen = {}
    const malformedValidation = await callTool(token, sessionId, "validate_plan", { document: malformed })
    expect(malformedValidation.result?.isError).toBeUndefined()
    expect(malformedValidation.structured?.valid).toBe(false)
    const errorPaths = (malformedValidation.structured?.errors as Array<{ path: string }>).map((error) => error.path)
    expect(errorPaths).toEqual(expect.arrayContaining(["quellen", "statuswerte", "wochen"]))
    expect(await readFile(calendarPath, "utf8")).toBe(savedBytes)
    const malformedSave = await callTool(token, sessionId, "save_plan", { document: malformed, expectedRevision: savedRevision })
    expect(malformedSave.result?.isError).toBe(true)
    expect(await readFile(calendarPath, "utf8")).toBe(savedBytes)
    expect(validateSaveContentArgs({ postId: "post-0001", document: {} })).toBe(false)
  })

  it("performs week-scoped revision-checked planning mutations without scaffolding or generating content", async () => {
    const token = await obtainToken("influence.read influence.content.write")
    const sessionId = await openSession(token)
    const original = (await callTool(token, sessionId, "get_plan", {})).structured as { document: any; revision: string }
    const originalWeek = structuredClone(original.document.wochen.find((entry: any) => entry.id === "2026-2027-W21"))

    const updated = await callTool(token, sessionId, "update_week_plan", {
      date: "2026-12-28",
      expectedRevision: original.revision,
      focus: "Gott macht Neues möglich",
      postPatches: [{
        postId: "post-0141",
        theme: "Mit dem Wochenspruch in die Woche — Weihnachten ist noch nicht vorbei.",
        publicationTime: "09:00"
      }],
      newIdeas: [
        {
          date: "2026-12-31",
          rubric: "Abendgebet",
          title: "Abendgebet — Was ich zurücklasse. Was ich Gott anvertraue.",
          publicationTime: "18:00"
        },
        {
          date: "2027-01-01",
          rubric: "Monatsspruch",
          title: "Monatsspruch — Gott sprach: Es werde Licht! (Gen 1,3)",
          publicationTime: "18:00"
        }
      ]
    })
    expect(updated.result?.isError).toBeUndefined()
    expect(updated.structured?.updatedPostIds).toEqual(["post-0141"])
    expect(updated.structured?.addedPostIds).toEqual(["post-0365", "post-0366"])
    expect(updated.structured?.scaffoldedPostIds).toEqual([])
    expect(updated.structured?.revision).not.toBe(original.revision)
    const updatedWeek = updated.structured?.week
    expect(updatedWeek.redaktioneller_fokus).toBe("Gott macht Neues möglich")
    expect(updatedWeek.beitraege.map((post: any) => post.id)).toEqual([
      "post-0141", "post-0142", "post-0143", "post-0144",
      "post-0365", "post-0145", "post-0366", "post-0146", "post-0147"
    ])
    const patched = updatedWeek.beitraege.find((post: any) => post.id === "post-0141")
    expect(patched.thema).toBe("Mit dem Wochenspruch in die Woche — Weihnachten ist noch nicht vorbei.")
    expect(patched.veroeffentlichungszeit).toBe("09:00")
    expect(patched.redaktionsfelder.veroeffentlichungszeit).toBe("09:00")
    expect(patched.liturgische_quelle).toEqual(originalWeek.beitraege.find((post: any) => post.id === "post-0141").liturgische_quelle)
    for (const id of ["post-0365", "post-0366"]) {
      const post = updatedWeek.beitraege.find((entry: any) => entry.id === id)
      expect(post).toMatchObject({ status: "Idee", veroeffentlichungszeit: "18:00" })
      expect(post.redaktionsfelder).toMatchObject({
        facebook_text: "", instagram_caption: "", mastodon_text: "", veroeffentlichungszeit: "18:00"
      })
    }
    await expect(readFile(join(contentDir, "2026-12-31", "post-0365", "content.json"), "utf8")).rejects.toThrow()
    await expect(readFile(join(contentDir, "2027-01-01", "post-0366", "content.json"), "utf8")).rejects.toThrow()

    const reread = (await callTool(token, sessionId, "get_plan", {})).structured as { document: any; revision: string }
    expect(reread.revision).toBe(updated.structured?.revision)
    expect(reread.document.meta.umfang.beitraege).toBe(366)
    for (const week of original.document.wochen) {
      if (week.id === "2026-2027-W21") continue
      expect(JSON.stringify(reread.document.wochen.find((entry: any) => entry.id === week.id))).toBe(JSON.stringify(week))
    }
    const savedBytes = await readFile(calendarPath, "utf8")

    const stale = await callTool(token, sessionId, "update_week_plan", {
      date: "2026-12-28",
      expectedRevision: original.revision,
      focus: "Veralteter Fokus"
    })
    expect(stale.result?.isError).toBe(true)
    expect(stale.result?.content?.[0]?.text).toMatch(/stale|conflict/i)
    expect(await readFile(calendarPath, "utf8")).toBe(savedBytes)

    const wrongWeekPost = await callTool(token, sessionId, "update_week_plan", {
      date: "2026-12-28",
      expectedRevision: reread.revision,
      postPatches: [{ postId: "post-0001", theme: "Nicht in dieser Woche" }]
    })
    expect(wrongWeekPost.result?.isError).toBe(true)
    expect(await readFile(calendarPath, "utf8")).toBe(savedBytes)

    const outsideWeekIdea = await callTool(token, sessionId, "update_week_plan", {
      date: "2026-12-28",
      expectedRevision: reread.revision,
      newIdeas: [{ date: "2027-02-01", rubric: "Abendgebet", title: "Außerhalb der Woche" }]
    })
    expect(outsideWeekIdea.result?.isError).toBe(true)
    const badTime = await callTool(token, sessionId, "update_week_plan", {
      date: "2026-12-28",
      expectedRevision: reread.revision,
      postPatches: [{ postId: "post-0141", publicationTime: "25:99" }]
    })
    expect(badTime.result?.isError).toBe(true)
    expect(await readFile(calendarPath, "utf8")).toBe(savedBytes)

    const scaffolded = await callTool(token, sessionId, "update_week_plan", {
      date: "2026-08-10",
      expectedRevision: reread.revision,
      newIdeas: [{ date: "2026-08-15", rubric: "Abendgebet", title: "Neue Abendidee", publicationTime: "18:00" }],
      scaffoldNewIdeas: true
    })
    expect(scaffolded.result?.isError).toBeUndefined()
    expect(scaffolded.structured?.addedPostIds).toEqual(["post-0367"])
    expect(scaffolded.structured?.scaffoldedPostIds).toEqual(["post-0367"])
    const scaffoldedContent = JSON.parse(await readFile(join(contentDir, "2026-08-15", "post-0367", "content.json"), "utf8"))
    expect(scaffoldedContent.id).toBe("post-0367")
    expect(scaffoldedContent.status).toBe("in Arbeit")
  })

  it("round-trips legacy social-only and combined blog/social content JSON without bypassing approval state", async () => {
    const token = await obtainToken("influence.read influence.content.write")
    const sessionId = await openSession(token)
    const tools = await listTools(token, sessionId)
    const byName = new Map(tools.map((tool) => [tool.name as string, tool]))
    const validateSaveContentArgs = clientValidator(byName.get("save_content_json")!.inputSchema)

    // Legacy social-only package (no blog, optional fields omitted).
    const scaffold = await callTool(token, sessionId, "scaffold_post", { postId: "post-0001" })
    expect(scaffold.result?.isError).toBeUndefined()
    const initialSocial = (await callTool(token, sessionId, "get_content_json", { postId: "post-0001" })).structured as any
    expect(initialSocial.document.id).toBe("post-0001")
    expect(initialSocial.document.blog).toBeUndefined()
    expect(initialSocial.document.channels).toBeUndefined()
    const modifiedSocial = structuredClone(initialSocial.document)
    modifiedSocial.status = "freigegeben"
    modifiedSocial.qa = { warnings: [], approved: true }
    modifiedSocial.editorial_core.title = "Überarbeiteter Titel"
    modifiedSocial.platforms.facebook.text = "Direkt gespeichert"
    modifiedSocial.visual.formats = ["4:5", "9:16"]
    expect(validateSaveContentArgs({
      postId: "post-0001",
      document: modifiedSocial,
      expectedRevision: initialSocial.contentRevision
    })).toBe(true)
    const savedSocial = await callTool(token, sessionId, "save_content_json", {
      postId: "post-0001",
      document: modifiedSocial,
      expectedRevision: initialSocial.contentRevision
    })
    expect(savedSocial.result?.isError).toBeUndefined()
    expect(savedSocial.structured?.document.status).toBe("in Arbeit")
    expect(savedSocial.structured?.document.qa.approved).toBe(false)
    expect(savedSocial.structured?.document.editorial_core.title).toBe("Überarbeiteter Titel")
    expect(savedSocial.structured?.document.platforms.facebook.text).toBe("Direkt gespeichert")
    expect(savedSocial.structured?.document.visual.formats).toEqual(["4:5", "9:16"])
    expect(savedSocial.structured?.document.blog).toBeUndefined()
    expect(savedSocial.structured?.contentRevision).not.toBe(initialSocial.contentRevision)
    const socialBytes = await readFile(join(contentDir, "2026-08-10", "post-0001", "content.json"), "utf8")

    const socialReread = (await callTool(token, sessionId, "get_content_json", { postId: "post-0001" })).structured as any
    expect(socialReread.contentRevision).toBe(savedSocial.structured?.contentRevision)
    expect(socialReread.document.editorial_core.title).toBe("Überarbeiteter Titel")
    expect(socialReread.document.blog).toBeUndefined()

    const staleSocial = await callTool(token, sessionId, "save_content_json", {
      postId: "post-0001",
      document: modifiedSocial,
      expectedRevision: initialSocial.contentRevision
    })
    expect(staleSocial.result?.isError).toBe(true)
    expect(staleSocial.result?.content?.[0]?.text).toMatch(/stale|conflict/i)
    expect(await readFile(join(contentDir, "2026-08-10", "post-0001", "content.json"), "utf8")).toBe(socialBytes)

    const malformedSocial = structuredClone(socialReread.document)
    malformedSocial.platforms.instagram.carousel = {}
    const malformedSocialSave = await callTool(token, sessionId, "save_content_json", {
      postId: "post-0001",
      document: malformedSocial,
      expectedRevision: socialReread.contentRevision
    })
    expect(malformedSocialSave.result?.isError).toBe(true)
    expect(await readFile(join(contentDir, "2026-08-10", "post-0001", "content.json"), "utf8")).toBe(socialBytes)

    // Combined blog/social package with nested arrays, scalar root fields and channels.
    const created = await callTool(token, sessionId, "create_post_idea", {
      weekDate: "2026-08-10",
      date: "2026-08-12",
      rubric: "Blog",
      title: "Kombinierter Beitrag",
      blog: true,
      social: true,
      blogExcerpt: "Kurz",
      author: "Redaktion"
    })
    expect(created.result?.isError).toBeUndefined()
    const createdPost = created.structured as any
    expect(createdPost.content.channels).toEqual({ social: true, blog: true })
    const postId = createdPost.post.postId
    const initialCombined = (await callTool(token, sessionId, "get_content_json", { postId })).structured as any
    expect(initialCombined.document.blog).toBeTruthy()
    expect(initialCombined.document.channels).toEqual({ social: true, blog: true })
    const modifiedCombined = structuredClone(initialCombined.document)
    modifiedCombined.status = "freigegeben"
    modifiedCombined.qa = { warnings: [], approved: true }
    modifiedCombined.blog.body = "Ein Absatz.\n\nNoch ein Absatz."
    modifiedCombined.blog.tags = ["Gemeinde", "Test"]
    modifiedCombined.blog.categories = ["Kirche"]
    modifiedCombined.blog.sources = [{ title: "Quelle", url: "https://example.org/source", note: "Hinweis" }]
    modifiedCombined.blog.media = [{ path: "assets/lead.webp", alt_text: "Beschreibung", credit: "Foto", role: "lead" }]
    modifiedCombined.blog.site_metadata = { layout: "article.njk", featured: true, order: 2, aliases: ["a", "b"] }
    modifiedCombined.platforms.instagram.carousel = [{ type: "text", text: "Karte 1" }, { type: "text", text: "Karte 2" }]
    expect(validateSaveContentArgs({
      postId,
      document: modifiedCombined,
      expectedRevision: initialCombined.contentRevision
    })).toBe(true)
    const savedCombined = await callTool(token, sessionId, "save_content_json", {
      postId,
      document: modifiedCombined,
      expectedRevision: initialCombined.contentRevision
    })
    expect(savedCombined.result?.isError).toBeUndefined()
    expect(savedCombined.structured?.document.status).toBe("in Arbeit")
    expect(savedCombined.structured?.document.qa.approved).toBe(false)
    expect(savedCombined.structured?.document.channels).toEqual({ social: true, blog: true })
    expect(savedCombined.structured?.document.blog.body).toContain("Noch ein Absatz.")
    expect(savedCombined.structured?.document.blog.tags).toEqual(["Gemeinde", "Test"])
    expect(savedCombined.structured?.document.blog.sources).toEqual([{ title: "Quelle", url: "https://example.org/source", note: "Hinweis" }])
    expect(savedCombined.structured?.document.blog.media).toEqual([{ path: "assets/lead.webp", alt_text: "Beschreibung", credit: "Foto", role: "lead" }])
    expect(savedCombined.structured?.document.blog.site_metadata).toEqual({ layout: "article.njk", featured: true, order: 2, aliases: ["a", "b"] })
    expect(savedCombined.structured?.document.platforms.instagram.carousel).toHaveLength(2)

    const combinedReread = (await callTool(token, sessionId, "get_content_json", { postId })).structured as any
    expect(combinedReread.contentRevision).toBe(savedCombined.structured?.contentRevision)
    expect(combinedReread.document.blog.tags).toEqual(["Gemeinde", "Test"])
    expect(combinedReread.document.platforms.instagram.carousel).toHaveLength(2)
    const approval = await callTool(token, sessionId, "get_qa", { postId })
    expect(approval.structured).toMatchObject({ postId, available: false })
    const status = await callTool(token, sessionId, "get_post_status", { postId })
    expect(status.structured?.status).toBe("in Arbeit")
    expect(status.structured?.publicationApproved).toBe(false)
  })

  it("keeps read-only and content-write OAuth tokens from mutating plans, approvals, or publication", async () => {
    const readToken = await obtainToken("influence.read")
    const readSession = await openSession(readToken)
    const calendarBefore = await readFile(calendarPath, "utf8")
    for (const [name, args] of [
      ["save_plan", { document: {} }],
      ["update_week_plan", { date: "2026-12-28", expectedRevision: "a".repeat(64), focus: "X" }],
      ["save_content_json", { postId: "post-0001", document: {} }]
    ] as const) {
      const denied = await callTool(readToken, readSession, name, args)
      expect(denied.response.status).toBe(403)
      expect(denied.response.headers.get("www-authenticate")).toContain('error="insufficient_scope"')
      expect(denied.body.error.data.required_scopes).toEqual(["influence.content.write"])
    }
    expect(await readFile(calendarPath, "utf8")).toBe(calendarBefore)

    const writeToken = await obtainToken("influence.read influence.content.write")
    const writeSession = await openSession(writeToken)
    for (const [name, args, requiredScopes] of [
      ["approve_post", { postId: "post-0001" }, ["influence.approve"]],
      ["approve_publication", { postId: "post-0001" }, ["influence.approve", "influence.publish"]],
      ["publish_now", { postId: "post-0001", platform: "mastodon", confirm: true }, ["influence.publish"]],
      ["schedule_publication", { postId: "post-0001", platform: "mastodon", at: "2026-08-11T09:00:00Z" }, ["influence.publish"]]
    ] as const) {
      const denied = await callTool(writeToken, writeSession, name, args)
      expect(denied.response.status).toBe(403)
      expect(denied.response.headers.get("www-authenticate")).toContain('error="insufficient_scope"')
      expect(denied.body.error.data.required_scopes).toEqual(requiredScopes)
    }
    expect(await readFile(calendarPath, "utf8")).toBe(calendarBefore)
    await expect(readFile(join(contentDir, "2026-08-10", "post-0001", "content.json"), "utf8")).rejects.toThrow()
    await expect(readFile(join(contentDir, "publication-jobs.json"), "utf8")).rejects.toThrow()
  })
})

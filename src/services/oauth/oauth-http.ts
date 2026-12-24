import type { IncomingMessage, ServerResponse } from "node:http"

import { OAuthError, influenceScopes, scopeDescriptions, type InfluenceScope } from "./oauth-service.js"
import type { OAuthService } from "./oauth-service.js"

const maxBodyBytes = 64 * 1024

/** Handles OAuth metadata, DCR, consent, token, and revocation HTTP endpoints. */
export async function handleOAuthHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  service: OAuthService
): Promise<boolean> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  const method = request.method ?? "GET"

  if (method === "GET" && (
    url.pathname === "/.well-known/oauth-protected-resource" ||
    url.pathname === "/.well-known/oauth-protected-resource/mcp"
  )) {
    sendJson(response, 200, service.protectedResourceMetadata())
    return true
  }

  if (method === "GET" && (
    url.pathname === "/.well-known/oauth-authorization-server" ||
    url.pathname === "/.well-known/openid-configuration"
  )) {
    sendJson(response, 200, service.authorizationServerMetadata())
    return true
  }

  if (method === "POST" && url.pathname === "/oauth/register") {
    try {
      const body = await readJsonBody(request)
      const result = await service.registerClient(body)
      sendJson(response, 201, result)
    } catch (error) {
      sendOAuthError(response, error)
    }
    return true
  }

  if (method === "GET" && url.pathname === "/oauth/authorize") {
    try {
      const params = url.searchParams
      const requestInfo = await service.validateAuthorizationRequest(params)
      const cookie = requestHeader(request, "cookie")
      if (!service.isOwnerSessionValid(cookie)) {
        redirectToPasskeyLogin(response, `${url.pathname}${url.search}`)
        return true
      }
      const consentToken = service.createConsentToken(params)
      sendHtml(response, 200, renderConsentPage(params, requestInfo.client.client_name, requestInfo.scopes, consentToken))
    } catch (error) {
      sendAuthorizeErrorHtml(response, error)
    }
    return true
  }

  if (method === "POST" && url.pathname === "/oauth/authorize") {
    try {
      const body = new URLSearchParams(await readBody(request))
      const params = new URLSearchParams()
      for (const key of ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]) {
        const value = body.get(key)
        if (value !== null) params.set(key, value)
      }
      const cookie = requestHeader(request, "cookie")
      if (!service.isOwnerSessionValid(cookie)) {
        redirectToPasskeyLogin(response, `/oauth/authorize?${params.toString()}`)
        return true
      }
      if (!service.verifyConsentToken(params, body.get("consent_token") ?? undefined)) {
        throw new OAuthError("invalid_request", "Invalid or missing OAuth consent token.", 403)
      }
      const decision = body.get("decision") === "approve"
      const redirect = await service.authorize(params, cookie, decision)
      response.writeHead(302, {
        location: redirect,
        "cache-control": "no-store",
        pragma: "no-cache"
      })
      response.end()
    } catch (error) {
      sendAuthorizeErrorHtml(response, error)
    }
    return true
  }

  if (method === "POST" && url.pathname === "/oauth/token") {
    try {
      const body = new URLSearchParams(await readBody(request))
      const basic = parseBasicAuth(request.headers.authorization)
      const grantType = body.get("grant_type") ?? ""
      const clientId = basic?.clientId ?? body.get("client_id") ?? undefined
      const clientSecret = basic?.clientSecret ?? body.get("client_secret") ?? undefined
      const result = await service.exchangeToken({
        grantType,
        clientId,
        clientSecret,
        code: body.get("code") ?? undefined,
        redirectUri: body.get("redirect_uri") ?? undefined,
        codeVerifier: body.get("code_verifier") ?? undefined,
        refreshToken: body.get("refresh_token") ?? undefined,
        scope: body.get("scope") ?? undefined,
        resource: body.get("resource") ?? undefined
      })
      sendJson(response, 200, result)
    } catch (error) {
      sendOAuthError(response, error, true)
    }
    return true
  }

  if (method === "POST" && url.pathname === "/oauth/revoke") {
    try {
      const body = new URLSearchParams(await readBody(request))
      const basic = parseBasicAuth(request.headers.authorization)
      const clientId = basic?.clientId ?? body.get("client_id") ?? ""
      const secret = basic?.clientSecret ?? body.get("client_secret") ?? undefined
      const token = body.get("token") ?? ""
      if (!clientId) throw new OAuthError("invalid_client", "client_id is required for token revocation.", 401)
      await service.authenticateClientCredentials(clientId, secret)
      await service.revokeToken(token, clientId)
      sendJson(response, 200, { revoked: true })
    } catch (error) {
      sendOAuthError(response, error)
    }
    return true
  }

  return false
}

function renderConsentPage(
  params: URLSearchParams,
  clientName: string,
  scopes: InfluenceScope[],
  consentToken: string
): string {
  const hidden = [
    ...["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
      .map((key) => {
        const value = params.get(key)
        return value === null ? "" : `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`
      }),
    `<input type="hidden" name="consent_token" value="${escapeHtml(consentToken)}">`
  ].join("\n")
  const scopeItems = scopes
    .map((scope) => `<li><strong>${escapeHtml(scope)}</strong><span>${escapeHtml(scopeDescriptions[scope] ?? "")}</span></li>`)
    .join("\n")
  const allScopes = influenceScopes.map((scope) => `<code>${escapeHtml(scope)}</code>`).join(" ")
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Influence Zugriff bestätigen</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;background:#f3f5f7;color:#17212b;margin:0;min-height:100vh;display:grid;place-items:center}
main{width:min(94vw,36rem);background:white;border-radius:16px;padding:2rem;box-shadow:0 1rem 3rem #17212b1f}
h1{margin-top:0;font-size:1.55rem}
.actions{display:flex;gap:.75rem;margin-top:1.5rem;flex-wrap:wrap}
button{padding:.75rem 1rem;border:0;border-radius:.5rem;font:inherit;font-weight:650;cursor:pointer;background:#145c9e;color:white}
button.deny{background:#e5e9ef;color:#17212b}
label{display:block;font-weight:600;margin:1rem 0 .35rem}
input[type=password]{width:100%;box-sizing:border-box;padding:.75rem;border:1px solid #bac6d3;border-radius:.5rem;font:inherit}
ul{padding-left:1.2rem}li{margin:.5rem 0}li span{display:block;color:#4c5c6b;font-size:.93rem}
.error{background:#fdecec;color:#8a1c1c;padding:.75rem;border-radius:.5rem}
code{font-size:.85em;background:#eef2f6;padding:.1rem .3rem;border-radius:.3rem}
.meta{color:#4c5c6b;font-size:.92rem}
</style>
</head>
<body>
<main>
<h1>Zugriff auf Influence erlauben?</h1>
<p><strong>${escapeHtml(clientName)}</strong> möchte auf deine Influence-Instanz zugreifen.</p>
<p class="meta">Du bist über den Passkey-Gateway dieser Influence-Instanz angemeldet. Eine Registrierung bei einem Drittanbieter gewährt keinen Zugriff auf Influence-Inhalte.</p>
<h2>Angeforderte Berechtigungen</h2>
<ul>${scopeItems}</ul>
<p class="meta">Verfügbare Scopes: ${allScopes}</p>
<form method="post" action="/oauth/authorize">
${hidden}
<div class="actions">
<button type="submit" name="decision" value="approve">Zugriff erlauben</button>
<button class="deny" type="submit" name="decision" value="deny">Ablehnen</button>
</div>
</form>
</main>
</body>
</html>`
}

function sendAuthorizeErrorHtml(response: ServerResponse, error: unknown): void {
  const message = error instanceof OAuthError ? `${error.error}: ${error.description}` : error instanceof Error ? error.message : "Invalid authorization request."
  sendHtml(response, error instanceof OAuthError ? error.status : 400, `<!doctype html><html lang="de"><meta charset="utf-8"><title>OAuth-Fehler</title><main style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:1rem"><h1>OAuth-Anfrage abgelehnt</h1><p>${escapeHtml(message)}</p></main></html>`)
}

function sendOAuthError(response: ServerResponse, error: unknown, tokenEndpoint = false): void {
  if (error instanceof OAuthError) {
    const headers: Record<string, string> = tokenEndpoint && error.error === "invalid_client"
      ? { "www-authenticate": 'Basic realm="influence-oauth"' }
      : {}
    sendJson(response, error.status, {
      error: error.error,
      error_description: error.description
    }, headers)
    return
  }
  sendJson(response, 500, { error: "server_error", error_description: "Internal OAuth error." })
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  })
  response.end(body)
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY"
  })
  response.end(body)
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > maxBodyBytes) throw new OAuthError("invalid_request", "Request body is too large.", 413)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"] ?? ""
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new OAuthError("invalid_request", "Expected application/json.")
  }
  try {
    const parsed = JSON.parse(await readBody(request))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object")
    return parsed as Record<string, unknown>
  } catch {
    throw new OAuthError("invalid_client_metadata", "Request body must be a valid JSON object.")
  }
}

function parseBasicAuth(value: string | undefined): { clientId: string; clientSecret: string } | undefined {
  if (!value || !value.toLowerCase().startsWith("basic ")) return undefined
  try {
    const decoded = Buffer.from(value.slice(6).trim(), "base64").toString("utf8")
    const separator = decoded.indexOf(":")
    if (separator < 0) return undefined
    return {
      clientId: decodeURIComponent(decoded.slice(0, separator)),
      clientSecret: decodeURIComponent(decoded.slice(separator + 1))
    }
  } catch {
    return undefined
  }
}

function redirectToPasskeyLogin(response: ServerResponse, nextPath: string): void {
  const safeNext = nextPath.startsWith("/") && !nextPath.startsWith("//") ? nextPath : "/"
  response.writeHead(302, {
    location: `/auth/login?next=${encodeURIComponent(safeNext)}`,
    "cache-control": "no-store",
    pragma: "no-cache"
  })
  response.end()
}

function requestHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  return Array.isArray(value) ? value[0] : value
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character] ?? character)
}

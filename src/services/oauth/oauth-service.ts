import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { withFileLock } from "../storage/file-lock.js"
import { fetchSafeMetadata, validateRedirectUri } from "./url-safety.js"
import { verifyPasskeySessionCookie } from "./passkey-session.js"

export const influenceScopes = [
  "influence.read",
  "influence.content.write",
  "influence.media.write",
  "influence.approve",
  "influence.publish",
  "influence.destructive"
] as const
export type InfluenceScope = (typeof influenceScopes)[number]

export const scopeDescriptions: Record<InfluenceScope, string> = {
  "influence.read": "Influence-Inhalte, Kalender, QA-Berichte, Vorschauen und Veröffentlichungsstatus lesen",
  "influence.content.write": "Beiträge, Blog-Artikel, Kalender und Chat-Revisionen erstellen oder bearbeiten",
  "influence.media.write": "Assets hochladen, löschen, Bilder generieren und Vorschauen/Reels rendern",
  "influence.approve": "QA-Ergebnisse prüfen, Inhalte freigeben oder Freigaben widerrufen",
  "influence.publish": "Veröffentlichungen planen, ausführen, abbrechen und Deployment-Status verwalten",
  "influence.destructive": "Beiträge oder Assets endgültig löschen und explizite Overrides ausführen"
}

export class OAuthError extends Error {
  constructor(
    public readonly error: string,
    public readonly description: string,
    public readonly status = 400
  ) {
    super(`${error}: ${description}`)
    this.name = "OAuthError"
  }
}

export interface OAuthClientRecord {
  client_id: string
  client_name: string
  redirect_uris: string[]
  grant_types: string[]
  response_types: string[]
  token_endpoint_auth_method: "none" | "client_secret_basic" | "client_secret_post"
  scope?: string
  client_id_issued_at: number
  client_secret_hash?: string
  client_secret_expires_at?: number
  registration_type: "dcr" | "cimd"
  cimd_cached_at?: number
}

interface AuthCodeRecord {
  code_hash: string
  client_id: string
  redirect_uri: string
  code_challenge: string
  scopes: InfluenceScope[]
  resource: string
  subject: string
  expires_at: number
  created_at: number
  used: boolean
}

interface AccessTokenRecord {
  token_hash: string
  client_id: string
  subject: string
  scopes: InfluenceScope[]
  resource: string
  issued_at: number
  expires_at: number
  revoked: boolean
  family_id: string
}

interface RefreshTokenRecord {
  token_hash: string
  client_id: string
  subject: string
  scopes: InfluenceScope[]
  resource: string
  issued_at: number
  expires_at: number
  revoked: boolean
  used: boolean
  family_id: string
}

interface OAuthState {
  clients: Record<string, OAuthClientRecord>
  authCodes: Record<string, AuthCodeRecord>
  accessTokens: Record<string, AccessTokenRecord>
  refreshTokens: Record<string, RefreshTokenRecord>
}

export interface OAuthServiceOptions {
  stateDir: string
  baseUrl: string
  allowDynamicClientRegistration?: boolean
  allowCimd?: boolean
  allowPrivateMetadataUrls?: boolean
  allowedRedirectOrigins?: string[]
  /** Shared secret from the existing Influence passkey gateway runtime store. */
  passkeySessionSecret: string | Buffer
  ownerSubject?: string
  accessTokenTtlSeconds?: number
  refreshTokenTtlSeconds?: number
  authCodeTtlSeconds?: number
  fetchImpl?: typeof fetch
  now?: () => Date
}

export interface OAuthTokenResponse {
  access_token: string
  token_type: "Bearer"
  expires_in: number
  refresh_token?: string
  scope: string
}

export interface VerifiedAccessToken {
  token: string
  clientId: string
  subject: string
  scopes: InfluenceScope[]
  resource: string
  expiresAt: number
}

/** OAuth 2.1 authorization server + resource server verifier persisted outside content. */
export class OAuthService {
  readonly issuer: string
  readonly resourceUrl: string
  private readonly storePath: string
  private readonly passkeySessionSecret: string | Buffer
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly accessTtl: number
  private readonly refreshTtl: number
  private readonly authCodeTtl: number

  constructor(private readonly options: OAuthServiceOptions) {
    const base = new URL(options.baseUrl)
    if (base.username || base.password) throw new Error("MCP_BASE_URL must not contain credentials.")
    this.issuer = base.origin + base.pathname.replace(/\/+$/, "")
    this.resourceUrl = `${this.issuer}/mcp`
    this.storePath = join(options.stateDir, "oauth-store.json")
    this.passkeySessionSecret = options.passkeySessionSecret
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => new Date())
    this.accessTtl = options.accessTokenTtlSeconds ?? 3600
    this.refreshTtl = options.refreshTokenTtlSeconds ?? 60 * 60 * 24 * 30
    this.authCodeTtl = options.authCodeTtlSeconds ?? 300
  }

  protectedResourceMetadataUrl(): string {
    const url = new URL(this.resourceUrl)
    return `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`
  }

  protectedResourceMetadata() {
    return {
      resource: this.resourceUrl,
      authorization_servers: [this.issuer],
      scopes_supported: [...influenceScopes],
      bearer_methods_supported: ["header"],
      resource_name: "Influence Editorial & Publishing Hub",
      resource_documentation: `${this.issuer}/docs/mcp`
    }
  }

  authorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: this.options.allowDynamicClientRegistration === false ? undefined : `${this.issuer}/oauth/register`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      registration_endpoint_auth_methods_supported: ["none"],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [...influenceScopes],
      resource_indicators_supported: true,
      resource_parameter_supported: true,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: this.options.allowCimd !== false,
      service_documentation: `${this.issuer}/docs/mcp`
    }
  }

  async registerClient(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.options.allowDynamicClientRegistration === false) {
      throw new OAuthError("invalid_request", "Dynamic client registration is disabled.", 404)
    }
    const redirectUrisRaw = input.redirect_uris
    if (!Array.isArray(redirectUrisRaw) || redirectUrisRaw.length === 0 || redirectUrisRaw.length > 20) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must contain 1-20 URIs.")
    }
    const allowLocalhost = this.options.allowPrivateMetadataUrls === true
    const redirectUris = [...new Set(redirectUrisRaw.map((value) => {
      if (typeof value !== "string") throw new OAuthError("invalid_redirect_uri", "redirect_uris must be strings.")
      try { return validateRedirectUri(value, allowLocalhost) } catch (error) {
        throw new OAuthError("invalid_redirect_uri", error instanceof Error ? error.message : "Invalid redirect URI.")
      }
    }))]
    if (this.options.allowedRedirectOrigins && this.options.allowedRedirectOrigins.length > 0) {
      for (const uri of redirectUris) {
        if (!this.options.allowedRedirectOrigins.includes(new URL(uri).origin)) {
          throw new OAuthError("invalid_redirect_uri", "Redirect URI origin is not allowed.")
        }
      }
    }
    const grantTypesRaw = Array.isArray(input.grant_types) ? input.grant_types : ["authorization_code", "refresh_token"]
    if (grantTypesRaw.some((value) => typeof value !== "string" || !["authorization_code", "refresh_token"].includes(value))) {
      throw new OAuthError("invalid_client_metadata", "Unsupported grant_types.")
    }
    const responseTypesRaw = Array.isArray(input.response_types) ? input.response_types : ["code"]
    if (responseTypesRaw.some((value) => value !== "code")) {
      throw new OAuthError("invalid_client_metadata", "Only response_type 'code' is supported.")
    }
    const authMethod = typeof input.token_endpoint_auth_method === "string"
      ? input.token_endpoint_auth_method
      : "none"
    if (!["none", "client_secret_basic", "client_secret_post"].includes(authMethod)) {
      throw new OAuthError("invalid_client_metadata", "Unsupported token_endpoint_auth_method.")
    }
    const scopes = typeof input.scope === "string" && input.scope.trim().length > 0
      ? this.parseScopes(input.scope)
      : [...influenceScopes]
    const clientName = typeof input.client_name === "string" && input.client_name.trim()
      ? input.client_name.trim().slice(0, 120)
      : "OAuth client"
    const clientId = `client-${randomBytes(16).toString("base64url")}`
    const issuedAt = Math.floor(this.now().getTime() / 1000)
    const clientSecret = authMethod === "none" ? undefined : randomBytes(32).toString("base64url")
    const record: OAuthClientRecord = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: [...new Set(grantTypesRaw as string[])],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod as OAuthClientRecord["token_endpoint_auth_method"],
      scope: scopes.join(" "),
      client_id_issued_at: issuedAt,
      ...(clientSecret ? { client_secret_hash: hashSecret(clientSecret), client_secret_expires_at: 0 } : {}),
      registration_type: "dcr"
    }
    await this.mutate((state) => { state.clients[clientId] = record })
    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_id_issued_at: issuedAt,
      ...(clientSecret ? { client_secret_expires_at: 0 } : {}),
      client_name: record.client_name,
      redirect_uris: record.redirect_uris,
      grant_types: record.grant_types,
      response_types: record.response_types,
      token_endpoint_auth_method: record.token_endpoint_auth_method,
      scope: record.scope
    }
  }

  async resolveClient(clientId: string): Promise<OAuthClientRecord | undefined> {
    if (!clientId || clientId.length > 2048) return undefined
    const state = await this.read()
    const existing = state.clients[clientId]
    if (existing) {
      if (existing.registration_type === "cimd" && (!existing.cimd_cached_at || this.now().getTime() - existing.cimd_cached_at > 3600_000)) {
        return this.fetchCimdClient(clientId)
      }
      return existing
    }
    if (this.options.allowCimd !== false && /^https:\/\//i.test(clientId)) {
      return this.fetchCimdClient(clientId)
    }
    return undefined
  }

  private async fetchCimdClient(clientId: string): Promise<OAuthClientRecord> {
    let metadata: Record<string, unknown>
    try {
      const parsed = await fetchSafeMetadata(clientId, {
        fetchImpl: this.fetchImpl,
        allowPrivate: this.options.allowPrivateMetadataUrls
      })
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Metadata must be an object.")
      metadata = parsed as Record<string, unknown>
    } catch (error) {
      throw new OAuthError("invalid_client", error instanceof Error ? error.message : "Could not load client metadata document.")
    }
    if (metadata.client_id !== clientId) {
      throw new OAuthError("invalid_client", "Client metadata document client_id does not match its URL.")
    }
    const redirectUrisRaw = metadata.redirect_uris
    if (!Array.isArray(redirectUrisRaw) || redirectUrisRaw.length === 0) {
      throw new OAuthError("invalid_client", "Client metadata document is missing redirect_uris.")
    }
    const allowLocalhost = this.options.allowPrivateMetadataUrls === true
    const redirectUris = redirectUrisRaw.map((value) => {
      if (typeof value !== "string") throw new OAuthError("invalid_client", "Invalid redirect URI in metadata.")
      try { return validateRedirectUri(value, allowLocalhost) } catch (error) {
        throw new OAuthError("invalid_client", error instanceof Error ? error.message : "Invalid redirect URI.")
      }
    })
    if (this.options.allowedRedirectOrigins?.length) {
      for (const uri of redirectUris) {
        if (!this.options.allowedRedirectOrigins.includes(new URL(uri).origin)) {
          throw new OAuthError("invalid_client", "Redirect URI origin is not allowed.")
        }
      }
    }
    // SEP-3149 / OpenAI CIMD transition: clients may publish a plural
    // token_endpoint_auth_methods_supported array plus a legacy singular
    // preference. Select a method from the intersection with what this
    // authorization server supports for CIMD clients (public client "none").
    const supportedCimdMethods = new Set(["none"])
    const declaredMethods = Array.isArray(metadata.token_endpoint_auth_methods_supported)
      ? metadata.token_endpoint_auth_methods_supported.filter((value): value is string => typeof value === "string")
      : []
    const singularPreference = typeof metadata.token_endpoint_auth_method === "string"
      ? metadata.token_endpoint_auth_method
      : undefined
    const offeredMethods = declaredMethods.length > 0
      ? [...new Set(declaredMethods)]
      : singularPreference
        ? [singularPreference]
        : ["none"]
    const intersection = offeredMethods.filter((method) => supportedCimdMethods.has(method))
    if (intersection.length === 0) {
      const offered = offeredMethods.join(", ") || "none"
      throw new OAuthError(
        "invalid_client",
        `CIMD client does not offer a supported token endpoint auth method (offered: ${offered}; supported: none).`
      )
    }
    const selectedAuthMethod = singularPreference && intersection.includes(singularPreference)
      ? singularPreference
      : intersection[0]
    if (selectedAuthMethod !== "none") {
      throw new OAuthError("invalid_client", "CIMD clients must use token_endpoint_auth_method 'none'.")
    }
    const record: OAuthClientRecord = {
      client_id: clientId,
      client_name: typeof metadata.client_name === "string" ? metadata.client_name.slice(0, 120) : "CIMD client",
      redirect_uris: redirectUris,
      grant_types: Array.isArray(metadata.grant_types) ? metadata.grant_types.filter((value): value is string => typeof value === "string") : ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: typeof metadata.scope === "string" ? metadata.scope : undefined,
      client_id_issued_at: Math.floor(this.now().getTime() / 1000),
      registration_type: "cimd",
      cimd_cached_at: this.now().getTime()
    }
    await this.mutate((state) => { state.clients[clientId] = record })
    return record
  }

  async validateAuthorizationRequest(params: URLSearchParams) {
    const responseType = params.get("response_type")
    if (responseType !== "code") throw new OAuthError("unsupported_response_type", "response_type must be code.")
    const clientId = params.get("client_id") ?? ""
    const client = await this.resolveClient(clientId)
    if (!client) throw new OAuthError("invalid_client", "Unknown or unreadable client_id.")
    if (!client.response_types.includes("code")) throw new OAuthError("unauthorized_client", "Client may not use authorization code flow.")
    if (!client.grant_types.includes("authorization_code")) throw new OAuthError("unauthorized_client", "Client is not registered for authorization_code.")
    const redirectUri = params.get("redirect_uri") ?? ""
    if (!client.redirect_uris.includes(redirectUri)) {
      throw new OAuthError("invalid_request", "redirect_uri must exactly match a registered redirect URI.")
    }
    const codeChallenge = params.get("code_challenge") ?? ""
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      throw new OAuthError("invalid_request", "code_challenge must be a valid PKCE S256 challenge.")
    }
    if ((params.get("code_challenge_method") ?? "") !== "S256") {
      throw new OAuthError("invalid_request", "code_challenge_method must be S256.")
    }
    const rawScope = params.get("scope")
    let scopes: InfluenceScope[]
    if (rawScope === null || rawScope.trim() === "") {
      // Ask for all scopes the client is allowed to use by default; for a client
      // registered without a scope restriction (the normal ChatGPT flow) this
      // means all supported Influence scopes in one consent.
      const allowedByClient = client.scope
        ? client.scope.split(/\s+/).filter((value): value is InfluenceScope => (influenceScopes as readonly string[]).includes(value))
        : [...influenceScopes]
      scopes = allowedByClient.length > 0 ? allowedByClient : [...influenceScopes]
    } else {
      scopes = this.parseScopes(rawScope)
    }
    const resourceRaw = params.get("resource")
    const resource = resourceRaw ? this.validateResource(resourceRaw) : this.resourceUrl
    const state = params.get("state") ?? undefined
    return { client, redirectUri, codeChallenge, scopes, resource, state }
  }

  /** Checks whether the request carries a valid signed passkey gateway session. */
  isOwnerSessionValid(cookieHeader: string | undefined): boolean {
    return verifyPasskeySessionCookie(cookieHeader, this.passkeySessionSecret, this.now().getTime()).valid
  }

  /** Short-lived HMAC token binding the consent form to the exact authorization request. */
  createConsentToken(params: URLSearchParams): string {
    return createHmac("sha256", this.passkeySessionSecret)
      .update(canonicalAuthorizationParams(params))
      .digest("base64url")
  }

  verifyConsentToken(params: URLSearchParams, token: string | undefined): boolean {
    if (!token) return false
    const expected = this.createConsentToken(params)
    const expectedDigest = createHash("sha256").update(expected).digest()
    const providedDigest = createHash("sha256").update(token).digest()
    return timingSafeEqual(expectedDigest, providedDigest)
  }

  async authorize(params: URLSearchParams, sessionCookie: string | undefined, approve: boolean): Promise<string> {
    if (!this.isOwnerSessionValid(sessionCookie)) {
      throw new OAuthError("login_required", "Owner passkey authentication is required.", 401)
    }
    const request = await this.validateAuthorizationRequest(params)
    const redirect = new URL(request.redirectUri)
    if (!approve) {
      redirect.searchParams.set("error", "access_denied")
      if (request.state) redirect.searchParams.set("state", request.state)
      redirect.searchParams.set("iss", this.issuer)
      return redirect.toString()
    }
    const code = randomBytes(32).toString("base64url")
    const nowMs = this.now().getTime()
    await this.mutate((state) => {
      cleanupState(state, nowMs)
      state.authCodes[hashToken(code)] = {
        code_hash: hashToken(code),
        client_id: request.client.client_id,
        redirect_uri: request.redirectUri,
        code_challenge: request.codeChallenge,
        scopes: request.scopes,
        resource: request.resource,
        subject: this.options.ownerSubject ?? "influence-owner",
        expires_at: nowMs + this.authCodeTtl * 1000,
        created_at: nowMs,
        used: false
      }
    })
    redirect.searchParams.set("code", code)
    if (request.state) redirect.searchParams.set("state", request.state)
    redirect.searchParams.set("iss", this.issuer)
    return redirect.toString()
  }

  async exchangeToken(input: {
    grantType: string
    clientId?: string
    clientSecret?: string
    code?: string
    redirectUri?: string
    codeVerifier?: string
    refreshToken?: string
    scope?: string
    resource?: string
  }): Promise<OAuthTokenResponse> {
    const clientId = input.clientId ?? ""
    const client = await this.resolveClient(clientId)
    if (!client) throw new OAuthError("invalid_client", "Unknown client_id.", 401)
    this.authenticateClient(client, input.clientSecret)

    if (input.grantType === "authorization_code") {
      if (!input.code) throw new OAuthError("invalid_request", "code is required.")
      if (!input.redirectUri) throw new OAuthError("invalid_request", "redirect_uri is required.")
      if (!input.codeVerifier) throw new OAuthError("invalid_request", "code_verifier is required.")
      const codeHash = hashToken(input.code)
      const codeVerifier = input.codeVerifier
      return this.mutateWithResult(async (state) => {
        cleanupState(state, this.now().getTime())
        const record = state.authCodes[codeHash]
        if (!record || record.used || record.expires_at < this.now().getTime()) {
          throw new OAuthError("invalid_grant", "Authorization code is invalid, expired, or already used.")
        }
        if (record.client_id !== client.client_id) throw new OAuthError("invalid_grant", "Authorization code belongs to another client.")
        if (record.redirect_uri !== input.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri mismatch.")
        const challenge = createHash("sha256").update(codeVerifier).digest("base64url")
        if (!safeEqual(challenge, record.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed.")
        if (input.resource && this.validateResource(input.resource) !== record.resource) {
          throw new OAuthError("invalid_target", "resource does not match the authorization request.")
        }
        if (!record.scopes.every((scope) => (client.scope ? client.scope.split(" ") : influenceScopes).includes(scope))) {
          throw new OAuthError("invalid_scope", "Authorized scope is not permitted for this client.")
        }
        record.used = true
        return this.issueTokenPair(state, client.client_id, record.subject, record.scopes, record.resource)
      })
    }

    if (input.grantType === "refresh_token") {
      if (!input.refreshToken) throw new OAuthError("invalid_request", "refresh_token is required.")
      const refreshHash = hashToken(input.refreshToken)
      return this.mutateWithResult(async (state) => {
        cleanupState(state, this.now().getTime())
        const record = state.refreshTokens[refreshHash]
        if (!record) throw new OAuthError("invalid_grant", "Refresh token is invalid.")
        if (record.client_id !== client.client_id) throw new OAuthError("invalid_grant", "Refresh token belongs to another client.")
        if (record.used) {
          revokeFamily(state, record.family_id)
          throw new OAuthError("invalid_grant", "Refresh token reuse detected; token family revoked.")
        }
        if (record.revoked || record.expires_at < this.now().getTime()) {
          throw new OAuthError("invalid_grant", "Refresh token is expired or revoked.")
        }
        if (input.resource && this.validateResource(input.resource) !== record.resource) {
          throw new OAuthError("invalid_target", "resource does not match the original grant.")
        }
        let scopes = record.scopes
        if (input.scope && input.scope.trim()) {
          const requested = this.parseScopes(input.scope)
          if (requested.some((scope) => !record.scopes.includes(scope))) {
            throw new OAuthError("invalid_scope", "Refresh scope may not exceed the originally granted scope.")
          }
          scopes = requested
        }
        record.used = true
        record.revoked = true
        return this.issueTokenPair(state, client.client_id, record.subject, scopes, record.resource, record.family_id)
      })
    }

    throw new OAuthError("unsupported_grant_type", "Only authorization_code and refresh_token are supported.")
  }

  async authenticateClientCredentials(clientId: string, clientSecret?: string): Promise<OAuthClientRecord> {
    const client = await this.resolveClient(clientId)
    if (!client) throw new OAuthError("invalid_client", "Unknown client_id.", 401)
    this.authenticateClient(client, clientSecret)
    return client
  }

  async revokeToken(token: string, clientId?: string): Promise<void> {
    if (!token) return
    const hash = hashToken(token)
    const nowMs = this.now().getTime()
    await this.mutate((state) => {
      cleanupState(state, nowMs)
      const access = state.accessTokens[hash]
      if (access && (!clientId || access.client_id === clientId)) {
        access.revoked = true
      }
      const refresh = state.refreshTokens[hash]
      if (refresh && (!clientId || refresh.client_id === clientId)) {
        refresh.revoked = true
        revokeFamily(state, refresh.family_id)
      }
    })
  }

  async verifyAccessToken(token: string): Promise<VerifiedAccessToken> {
    const hash = hashToken(token)
    const state = await this.read()
    const record = state.accessTokens[hash]
    const nowMs = this.now().getTime()
    if (!record || record.revoked || record.expires_at <= nowMs) {
      throw new OAuthError("invalid_token", "Access token is invalid, expired, or revoked.", 401)
    }
    if (record.resource !== this.resourceUrl) {
      throw new OAuthError("invalid_token", "Access token audience does not match this resource server.", 401)
    }
    return {
      token,
      clientId: record.client_id,
      subject: record.subject,
      scopes: record.scopes,
      resource: record.resource,
      expiresAt: record.expires_at
    }
  }

  async listAdminState() {
    const state = await this.read()
    return {
      clients: Object.values(state.clients).map((client) => ({
        clientId: client.client_id,
        clientName: client.client_name,
        redirectUris: client.redirect_uris,
        registrationType: client.registration_type,
        authMethod: client.token_endpoint_auth_method,
        issuedAt: client.client_id_issued_at
      })),
      activeAccessTokens: Object.values(state.accessTokens).filter((token) => !token.revoked && token.expires_at > this.now().getTime()).length,
      activeRefreshTokens: Object.values(state.refreshTokens).filter((token) => !token.revoked && !token.used && token.expires_at > this.now().getTime()).length
    }
  }

  async revokeAll(): Promise<{ revokedAccess: number; revokedRefresh: number }> {
    const nowMs = this.now().getTime()
    return this.mutateWithResult(async (state) => {
      let revokedAccess = 0
      let revokedRefresh = 0
      for (const token of Object.values(state.accessTokens)) {
        if (!token.revoked && token.expires_at > nowMs) { token.revoked = true; revokedAccess++ }
      }
      for (const token of Object.values(state.refreshTokens)) {
        if (!token.revoked && token.expires_at > nowMs) { token.revoked = true; revokedRefresh++ }
      }
      state.authCodes = {}
      return { revokedAccess, revokedRefresh }
    })
  }

  async revokeClient(clientId: string): Promise<boolean> {
    return this.mutateWithResult(async (state) => {
      if (!state.clients[clientId]) return false
      delete state.clients[clientId]
      for (const token of Object.values(state.accessTokens)) if (token.client_id === clientId) token.revoked = true
      for (const token of Object.values(state.refreshTokens)) if (token.client_id === clientId) token.revoked = true
      return true
    })
  }

  private authenticateClient(client: OAuthClientRecord, providedSecret?: string): void {
    if (client.token_endpoint_auth_method === "none") return
    if (!providedSecret || !client.client_secret_hash) {
      throw new OAuthError("invalid_client", "Client authentication is required.", 401)
    }
    if (!safeEqual(hashSecret(providedSecret), client.client_secret_hash)) {
      throw new OAuthError("invalid_client", "Client authentication failed.", 401)
    }
  }

  private issueTokenPair(
    state: OAuthState,
    clientId: string,
    subject: string,
    scopes: InfluenceScope[],
    resource: string,
    familyId = randomBytes(16).toString("base64url")
  ): OAuthTokenResponse {
    const nowMs = this.now().getTime()
    const accessToken = randomBytes(32).toString("base64url")
    const refreshToken = randomBytes(48).toString("base64url")
    state.accessTokens[hashToken(accessToken)] = {
      token_hash: hashToken(accessToken),
      client_id: clientId,
      subject,
      scopes,
      resource,
      issued_at: nowMs,
      expires_at: nowMs + this.accessTtl * 1000,
      revoked: false,
      family_id: familyId
    }
    state.refreshTokens[hashToken(refreshToken)] = {
      token_hash: hashToken(refreshToken),
      client_id: clientId,
      subject,
      scopes,
      resource,
      issued_at: nowMs,
      expires_at: nowMs + this.refreshTtl * 1000,
      revoked: false,
      used: false,
      family_id: familyId
    }
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.accessTtl,
      refresh_token: refreshToken,
      scope: scopes.join(" ")
    }
  }

  private parseScopes(value: string): InfluenceScope[] {
    const requested = [...new Set(value.split(/\s+/).filter(Boolean))]
    if (requested.length === 0) throw new OAuthError("invalid_scope", "scope must not be empty.")
    const scopes: InfluenceScope[] = []
    for (const scope of requested) {
      if (!(influenceScopes as readonly string[]).includes(scope)) {
        throw new OAuthError("invalid_scope", `Unsupported scope: ${scope}`)
      }
      scopes.push(scope as InfluenceScope)
    }
    return scopes
  }

  private validateResource(value: string): string {
    const normalized = value.replace(/\/+$/, "")
    if (normalized !== this.resourceUrl.replace(/\/+$/, "")) {
      throw new OAuthError("invalid_target", "resource must equal the canonical MCP resource URI.")
    }
    return this.resourceUrl
  }

  private async read(): Promise<OAuthState> {
    try {
      const parsed = JSON.parse(await readFile(this.storePath, "utf8")) as Partial<OAuthState>
      return {
        clients: parsed.clients ?? {},
        authCodes: parsed.authCodes ?? {},
        accessTokens: parsed.accessTokens ?? {},
        refreshTokens: parsed.refreshTokens ?? {}
      }
    } catch {
      return { clients: {}, authCodes: {}, accessTokens: {}, refreshTokens: {} }
    }
  }

  private async write(state: OAuthState): Promise<void> {
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 })
    const temp = `${this.storePath}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    const { rename } = await import("node:fs/promises")
    await rename(temp, this.storePath)
  }

  private async mutate(mutator: (state: OAuthState) => void): Promise<void> {
    await withFileLock(this.storePath, async () => {
      const state = await this.read()
      mutator(state)
      await this.write(state)
    })
  }

  private async mutateWithResult<T>(mutator: (state: OAuthState) => Promise<T> | T): Promise<T> {
    return withFileLock(this.storePath, async () => {
      const state = await this.read()
      try {
        const result = await mutator(state)
        await this.write(state)
        return result
      } catch (error) {
        // Persist intentional state changes such as refresh-token family revocation
        // even when the request returns an OAuth error.
        await this.write(state)
        throw error
      }
    })
  }
}

function canonicalAuthorizationParams(params: URLSearchParams): string {
  const keys = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
  return keys
    .map((key) => `${key}=${params.get(key) ?? ""}`)
    .join("&")
}

function cleanupState(state: OAuthState, nowMs: number): void {
  for (const [key, code] of Object.entries(state.authCodes)) {
    if (code.used || code.expires_at <= nowMs - 60_000) delete state.authCodes[key]
  }
  for (const [key, token] of Object.entries(state.accessTokens)) {
    if (token.expires_at <= nowMs - 60_000 || token.revoked && token.expires_at <= nowMs + 3600_000) {
      if (token.expires_at <= nowMs - 60_000) delete state.accessTokens[key]
    }
  }
  for (const [key, token] of Object.entries(state.refreshTokens)) {
    if (token.expires_at <= nowMs - 60_000) delete state.refreshTokens[key]
  }
}

function revokeFamily(state: OAuthState, familyId: string): void {
  for (const token of Object.values(state.accessTokens)) if (token.family_id === familyId) token.revoked = true
  for (const token of Object.values(state.refreshTokens)) if (token.family_id === familyId) token.revoked = true
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex")
}

function safeEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest()
  const rightHash = createHash("sha256").update(right).digest()
  return timingSafeEqual(leftHash, rightHash)
}

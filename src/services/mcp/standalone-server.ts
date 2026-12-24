import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

import { handleOAuthHttpRequest } from "../oauth/oauth-http.js"
import type { McpRuntimeBundle } from "./runtime.js"
import { redactMessage } from "../app/errors.js"

export function createMcpStandaloneServer(bundle: McpRuntimeBundle) {
  return createServer(async (request: IncomingMessage, response: ServerResponse) => {
    try {
      if (await handleOAuthHttpRequest(request, response, bundle.oauth)) return
      if (await bundle.mcpService.handle(request, response)) return
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/healthz") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
        response.end(JSON.stringify({ ok: true, mcp: `${bundle.oauth.issuer}/mcp`, oauth: true }))
        return
      }
      response.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
      response.end(JSON.stringify({ error: "not_found" }))
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
        response.end(JSON.stringify({ error: "internal_error", error_description: redactMessage(error instanceof Error ? error.message : "Unbekannter Fehler.") }))
      } else {
        response.end()
      }
    }
  })
}

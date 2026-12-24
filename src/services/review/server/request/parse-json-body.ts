import type { IncomingMessage } from "node:http"

export async function parseJsonBody<T>(request: IncomingMessage): Promise<T> {
  const limit = (() => {
    const raw = process.env.JSON_BODY_LIMIT?.trim()
    const parsed = raw ? Number(raw) : NaN
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 2 * 1024 * 1024
  })()
  const declared = Number(request.headers?.["content-length"] ?? 0)
  if (declared > limit) throw Object.assign(new Error("Request body is too large."), { statusCode: 413 })
  const chunks: Buffer[] = []
  let total = 0

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > limit) throw Object.assign(new Error("Request body is too large."), { statusCode: 413 })
    chunks.push(buffer)
  }

  if (chunks.length === 0) {
    return {} as T
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T
  } catch {
    throw Object.assign(new Error("Request body is not valid JSON."), { statusCode: 400 })
  }
}

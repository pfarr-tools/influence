import type { IncomingMessage } from "node:http"

const defaultLimit = 25 * 1024 * 1024

function bodyLimit(): number {
  const raw = process.env.UPLOAD_MAX_BYTES?.trim()
  const parsed = raw ? Number(raw) : NaN
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultLimit
}

export async function parseFormBody(
  request: IncomingMessage
): Promise<{
  get(name: string): string
  getAll(name: string): string[]
  getFile(name: string): { buffer: Buffer; fileName: string; mimeType: string } | undefined
}> {
  const declared = Number(request.headers?.["content-length"] ?? 0)
  const limit = bodyLimit()
  if (declared > limit) throw Object.assign(new Error("Upload is too large."), { statusCode: 413 })
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > limit) throw Object.assign(new Error("Upload is too large."), { statusCode: 413 })
    chunks.push(buffer)
  }
  const body = Buffer.concat(chunks)
  const formData = await new Response(body, {
    headers: { "content-type": String(request.headers?.["content-type"] ?? "") }
  }).formData()
  const values = new Map<string, string[]>()
  const files = new Map<string, { buffer: Buffer; fileName: string; mimeType: string }>()

  for (const [name, value] of formData.entries()) {
    if (typeof value === "string") {
      values.set(name, [...(values.get(name) ?? []), value.trim()])
      continue
    }
    if (value.size === 0) continue
    files.set(name, {
      buffer: Buffer.from(await value.arrayBuffer()),
      fileName: value.name,
      mimeType: value.type
    })
  }

  return {
    get: (name: string) => values.get(name)?.[0] ?? "",
    getAll: (name: string) => values.get(name) ?? [],
    getFile: (name: string) => files.get(name)
  }
}

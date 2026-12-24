import { appendFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"

import { withFileLock } from "../storage/file-lock.js"
import { redactMessage } from "../app/errors.js"

export interface AuditEvent {
  at: string
  principal?: string
  clientId?: string
  scope?: string
  operation: string
  outcome: "success" | "failure" | "denied"
  target?: string
  details?: Record<string, unknown>
  error?: string
}

const forbiddenDetailKey = /token|secret|password|authorization|credential|base64|buffer|body/i

/** Appends redacted, structured audit records outside content/deployment trees. */
export class AuditLog {
  readonly path: string

  constructor(stateDir: string, fileName = "audit.log.jsonl") {
    this.path = join(stateDir, fileName)
  }

  async append(event: Omit<AuditEvent, "at">): Promise<void> {
    const entry: AuditEvent = {
      at: new Date().toISOString(),
      ...event,
      ...(event.details ? { details: redactDetails(event.details) } : {}),
      ...(event.error ? { error: redactMessage(event.error) } : {})
    }
    await withFileLock(this.path, async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      await appendFile(this.path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 })
    })
  }

  async tail(limit = 100): Promise<AuditEvent[]> {
    const { readFile } = await import("node:fs/promises")
    try {
      const lines = (await readFile(this.path, "utf8")).trim().split("\n").filter(Boolean)
      return lines.slice(-limit).map((line) => JSON.parse(line) as AuditEvent)
    } catch {
      return []
    }
  }
}

function redactDetails(details: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(details)
      .filter(([key]) => !forbiddenDetailKey.test(key))
      .map(([key, value]) => [
        key,
        typeof value === "string" ? redactMessage(value).slice(0, 300) : value
      ])
  )
}

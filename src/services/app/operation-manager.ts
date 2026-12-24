import { randomUUID } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { DomainError, redactMessage } from "./errors.js"
import { withFileLock } from "../storage/file-lock.js"
import { writeJsonFile } from "../content/content-storage.js"

export type OperationStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"

export interface OperationRecord {
  id: string
  kind: string
  status: OperationStatus
  createdAt: string
  updatedAt: string
  startedAt?: string
  finishedAt?: string
  progress?: { step?: string; current?: number; total?: number; message?: string }
  result?: unknown
  error?: string
  cancelRequested?: boolean
  principal?: string
  clientId?: string
}

export class OperationCancelledError extends Error {
  constructor() {
    super("Operation was cancelled.")
    this.name = "OperationCancelledError"
  }
}

export interface OperationContext {
  readonly id: string
  readonly signal: AbortSignal
  progress(progress: NonNullable<OperationRecord["progress"]>): Promise<void>
  throwIfCancelled(): void
}

type Worker = (context: OperationContext) => Promise<unknown>

interface PersistedOperations {
  operations: Record<string, OperationRecord>
}

/** Durable async operation registry for slow generation, rendering, and batch work. */
export class OperationManager {
  private readonly filePath: string
  private readonly controllers = new Map<string, AbortController>()
  private readonly workers = new Map<string, Worker>()

  constructor(private readonly stateDir: string) {
    this.filePath = join(stateDir, "operations.json")
  }

  async list(options: { status?: OperationStatus; limit?: number; offset?: number } = {}): Promise<OperationRecord[]> {
    const records = Object.values((await this.read()).operations)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    const filtered = options.status ? records.filter((record) => record.status === options.status) : records
    const offset = options.offset ?? 0
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
    return filtered.slice(offset, offset + limit)
  }

  async get(id: string): Promise<OperationRecord | undefined> {
    return (await this.read()).operations[id]
  }

  async start(
    kind: string,
    worker: Worker,
    metadata: { principal?: string; clientId?: string; inputSummary?: Record<string, unknown> } = {}
  ): Promise<OperationRecord> {
    const id = `op-${randomUUID()}`
    const now = new Date().toISOString()
    const record: OperationRecord = {
      id,
      kind,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      principal: metadata.principal,
      clientId: metadata.clientId
    }
    await this.mutate((operations) => { operations[id] = record })
    const controller = new AbortController()
    this.controllers.set(id, controller)
    this.workers.set(id, worker)

    void (async () => {
      try {
        const current = await this.get(id)
        if (!current || current.cancelRequested) {
          await this.finish(id, { status: "cancelled" })
          return
        }
        await this.update(id, { status: "running", startedAt: new Date().toISOString() })
        const result = await worker({
          id,
          signal: controller.signal,
          progress: async (progress) => {
            await this.update(id, { progress }).catch(() => undefined)
          },
          throwIfCancelled: () => {
            if (controller.signal.aborted) throw new OperationCancelledError()
          }
        })
        if (controller.signal.aborted) {
          await this.finish(id, { status: "cancelled" }).catch(() => undefined)
        } else {
          await this.finish(id, { status: "succeeded", result: sanitizeOperationResult(result) }).catch(() => undefined)
        }
      } catch (error) {
        if (controller.signal.aborted || error instanceof OperationCancelledError) {
          await this.finish(id, { status: "cancelled" }).catch(() => undefined)
        } else {
          const message = redactMessage(error instanceof Error ? error.message : String(error))
          await this.finish(id, { status: "failed", error: message }).catch(() => undefined)
        }
      } finally {
        this.controllers.delete(id)
        await this.mutate((operations) => {
          if (operations[id]) delete operations[id].cancelRequested
        }).catch(() => undefined)
      }
    })()

    return (await this.get(id)) ?? record
  }

  async cancel(id: string, _principal?: string): Promise<OperationRecord> {
    const record = await this.get(id)
    if (!record) throw new DomainError("not_found", `Operation "${id}" not found.`)
    if (["succeeded", "failed", "cancelled"].includes(record.status)) return record
    this.controllers.get(id)?.abort()
    await this.mutate((operations) => {
      if (operations[id]) {
        operations[id]!.cancelRequested = true
        operations[id]!.updatedAt = new Date().toISOString()
      }
    })
    const next = await this.get(id)
    return next ?? record
  }

  async retry(id: string): Promise<OperationRecord> {
    const record = await this.get(id)
    if (!record) throw new DomainError("not_found", `Operation "${id}" not found.`)
    const worker = this.workers.get(id)
    if (!worker) {
      throw new DomainError("unsupported", "This operation cannot be retried after restart; start a new operation instead.")
    }
    if (record.status !== "failed" && record.status !== "cancelled") {
      throw new DomainError("precondition_failed", "Only failed or cancelled operations can be retried.")
    }
    return this.start(record.kind, worker, { principal: record.principal, clientId: record.clientId })
  }

  /** Marks operations interrupted by a restart so clients receive actionable state. */
  async recoverInterrupted(): Promise<void> {
    await this.mutate((operations) => {
      for (const record of Object.values(operations)) {
        if (record.status === "queued" || record.status === "running") {
          record.status = "failed"
          record.error = "Operation was interrupted by a server restart; retry by starting it again."
          record.finishedAt = new Date().toISOString()
          record.updatedAt = record.finishedAt
        }
      }
    })
  }

  private async update(id: string, patch: Partial<OperationRecord>): Promise<void> {
    await this.mutate((operations) => {
      const current = operations[id]
      if (!current) return
      operations[id] = { ...current, ...patch, updatedAt: new Date().toISOString() }
    })
  }

  private async finish(id: string, patch: Partial<OperationRecord>): Promise<void> {
    await this.mutate((operations) => {
      const current = operations[id]
      if (!current) return
      operations[id] = {
        ...current,
        ...patch,
        finishedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
      // Keep the registry bounded while retaining recent terminal operations.
      const terminal = Object.values(operations)
        .filter((record) => ["succeeded", "failed", "cancelled"].includes(record.status))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      for (const stale of terminal.slice(0, Math.max(0, terminal.length - 200))) {
        delete operations[stale.id]
      }
    })
  }

  private async read(): Promise<PersistedOperations> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<PersistedOperations>
      return { operations: parsed.operations ?? {} }
    } catch {
      return { operations: {} }
    }
  }

  private async mutate(mutator: (operations: Record<string, OperationRecord>) => void): Promise<void> {
    await withFileLock(this.filePath, async () => {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
      const state = await this.read()
      mutator(state.operations)
      await writeJsonFile(this.filePath, state)
    })
  }
}

function sanitizeOperationResult(value: unknown): unknown {
  try {
    const serialized = JSON.stringify(value, (key, entry) => {
      if (/token|secret|password|authorization|credential/i.test(key)) return undefined
      if (typeof entry === "string" && /(?:\/(?:home|Users|root|var|opt|srv|tmp|app|mnt)\/[^\s"'`]+)/.test(entry)) {
        return entry.replace(/(?:\/(?:home|Users|root|var|opt|srv|tmp|app|mnt)\/[^\s"'`]+)/g, "<local-path>")
      }
      return entry
    })
    return serialized ? JSON.parse(serialized) : undefined
  } catch {
    return undefined
  }
}

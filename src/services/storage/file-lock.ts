import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

export interface FileLockOptions {
  staleAfterMs?: number
  timeoutMs?: number
  pollIntervalMs?: number
}

function lockDirectory(): string {
  return resolve(process.env.INFLUENCE_LOCK_DIR?.trim() || join(tmpdir(), "influence-locks"))
}

function lockPathFor(target: string): string {
  const digest = createHash("sha256").update(resolve(target)).digest("hex")
  return join(lockDirectory(), `${digest}.lock`)
}

/**
 * Serializes asynchronous work across requests, workers, and separate processes.
 * The lock file carries the owner PID and creation time for diagnostics and stale recovery.
 */
export interface FileLockHandle {
  target: string
  lockPath: string
  handle: Awaited<ReturnType<typeof open>>
}

export async function acquireFileLock(
  target: string,
  options: FileLockOptions = {}
): Promise<FileLockHandle> {
  const lockPath = lockPathFor(target)
  const staleAfterMs = options.staleAfterMs ?? 30_000
  const timeoutMs = options.timeoutMs ?? 15_000
  const pollIntervalMs = options.pollIntervalMs ?? 20
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  const startedAt = Date.now()
  let handle: Awaited<ReturnType<typeof open>> | undefined

  while (!handle) {
    try {
      handle = await open(lockPath, "wx", 0o600)
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
        "utf8"
      )
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== "EEXIST") throw error
      await removeStaleLock(lockPath, staleAfterMs)
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Zeitüberschreitung beim Warten auf die Dateisperre für "${target}".`)
      }
      await sleep(pollIntervalMs + Math.floor(Math.random() * 10))
    }
  }
  return { target, lockPath, handle }
}

export async function releaseFileLock(lock: FileLockHandle | null | undefined): Promise<void> {
  if (!lock) return
  await lock.handle.close().catch(() => undefined)
  await unlink(lock.lockPath).catch(() => undefined)
}

export async function withFileLock<T>(
  target: string,
  work: () => Promise<T>,
  options: FileLockOptions = {}
): Promise<T> {
  const lock = await acquireFileLock(target, options)
  try {
    return await work()
  } finally {
    await releaseFileLock(lock)
  }
}

async function removeStaleLock(lockPath: string, staleAfterMs: number): Promise<void> {
  try {
    const info = await stat(lockPath)
    if (Date.now() - info.mtimeMs > staleAfterMs) {
      await unlink(lockPath).catch(() => undefined)
    }
  } catch {
    // Another process may already have released the lock.
  }
}

/** Writes a file atomically by placing a temp file in the same directory and renaming it. */
export async function atomicWriteFile(
  path: string,
  data: string | Buffer,
  options: { mode?: number } = {}
): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const temporaryPath = join(directory, `.${randomUUID()}.tmp`)
  try {
    await writeFile(temporaryPath, data, options)
    await rename(temporaryPath, path)
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined)
    throw error
  }
}

/** Writes pretty JSON atomically; callers that read-modify-write should hold a file lock. */
export async function atomicWriteJsonFile(path: string, value: unknown): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** Reads a JSON file, returning undefined when missing or malformed. */
export async function readOptionalJsonFile<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T
  } catch {
    return undefined
  }
}

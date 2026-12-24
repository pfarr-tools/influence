/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { OperationManager } from "../src/services/app/operation-manager.js"

describe("OperationManager", () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "influence-ops-"))
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it("persists async operation progress/results and supports polling and cancellation", async () => {
    const manager = new OperationManager(tempDir)
    const started = await manager.start("slow_test", async (context) => {
      await context.progress({ step: "phase-1", current: 1, total: 2 })
      await new Promise((resolve) => setTimeout(resolve, 20))
      context.throwIfCancelled()
      await context.progress({ step: "phase-2", current: 2, total: 2 })
      return { ok: true, secret: "must-be-removed", token: "hidden" }
    }, { principal: "owner", clientId: "client-1" })
    expect(started.status).toBe("queued")
    await new Promise((resolve) => setTimeout(resolve, 80))
    const done = await manager.get(started.id)
    expect(done?.status).toBe("succeeded")
    expect((done?.result as any).ok).toBe(true)
    expect((done?.result as any).secret).toBeUndefined()
    expect((done?.result as any).token).toBeUndefined()
    expect((await new OperationManager(tempDir).list()).some((record) => record.id === started.id)).toBe(true)

    const long = await manager.start("cancel_test", async (context) => {
      await context.progress({ step: "running" })
      for (let i = 0; i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        context.throwIfCancelled()
      }
      return { finished: true }
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const cancelled = await manager.cancel(long.id)
    expect(cancelled.status).not.toBe("succeeded")
    await new Promise((resolve) => setTimeout(resolve, 40))
    const afterCancel = await manager.get(long.id)
    expect(afterCancel?.status).toBe("cancelled")
  })

  it("marks interrupted queued/running operations failed after restart", async () => {
    const manager = new OperationManager(tempDir)
    const record = await manager.start("will_interrupt", async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000))
      return { ok: true }
    })
    // Simulate a crashed process snapshot by constructing a fresh manager while running.
    const recovered = new OperationManager(tempDir)
    await recovered.recoverInterrupted()
    const state = await recovered.get(record.id)
    expect(state?.status).toBe("failed")
    expect(state?.error).toMatch(/restart/i)
    await manager.cancel(record.id)
  })
})

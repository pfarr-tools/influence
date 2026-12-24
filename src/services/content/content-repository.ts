import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolve } from "node:path"

import type { RuntimeConfig } from "../../config/runtime-config.js"

const execFileAsync = promisify(execFile)
const repositoryRoot = resolve(process.cwd(), "content")
let syncQueue = Promise.resolve()

/**
 * Commits and pushes changes made to the standalone content repository.
 *
 * The queue prevents concurrent review requests from modifying the same Git
 * index at the same time.
 */
export function syncContentRepository(
  message: string,
  runtimeConfig: RuntimeConfig
): Promise<void> {
  if (!usesStandaloneContentRepository(runtimeConfig)) {
    return Promise.resolve()
  }

  const run = syncQueue.then(() => commitAndPush(message))
  syncQueue = run.catch(() => undefined)
  return run
}

function usesStandaloneContentRepository(runtimeConfig: RuntimeConfig): boolean {
  return resolve(runtimeConfig.outputDir) === repositoryRoot
}

async function commitAndPush(message: string): Promise<void> {
  const status = await runGit(["status", "--porcelain", "--untracked-files=all"])
  if (status.stdout.trim().length === 0) {
    return
  }

  await runGit(["add", "--all"])
  await runGit(["commit", "-m", buildCommitMessage(message)])
  await runGit(["push"])
}

async function runGit(args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync("git", ["-C", repositoryRoot, ...args], {
      cwd: process.cwd(),
      maxBuffer: 10 * 1024 * 1024
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Content repository operation failed: ${detail}`)
  }
}

function buildCommitMessage(message: string): string {
  const normalized = message.replace(/\s+/g, " ").trim()
  return normalized.length > 0 ? normalized : "Update content"
}

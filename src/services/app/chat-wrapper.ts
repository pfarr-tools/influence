import { readdir } from "node:fs/promises"
import { join } from "node:path"

import type { RuntimeConfig } from "../../config/runtime-config.js"
import type { Calendar } from "../../domain/calendar.js"
import type { ContentChatServiceDependencies, ContentChatSessionInput } from "../review/content-chat-service.js"
import {
  appendDiscussionMessage,
  applyContentChatRevision,
  loadContentChatSession,
  requestContentChatRevision,
  startContentChatSession
} from "../review/content-chat-service.js"

export async function startContentChatSessionForApp(
  input: ContentChatSessionInput,
  options: { initialPrompt?: string; model: string },
  dependencies: ContentChatServiceDependencies
) {
  return startContentChatSession(input, options, dependencies)
}

export async function listChatSessions(outputRoot: string) {
  const directory = join(outputRoot, "chat-sessions")
  let entries: string[]
  try {
    entries = (await readdir(directory)).filter((name) => name.endsWith(".json"))
  } catch {
    return []
  }
  const sessions = []
  for (const file of entries) {
    try {
      const session = await loadContentChatSession(file.slice(0, -5), outputRoot)
      sessions.push(summarizeSession(session))
    } catch {
      // Ignore malformed/removed sessions while listing other sessions.
    }
  }
  return sessions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

export async function getChatSession(sessionId: string, outputRoot: string) {
  const session = await loadContentChatSession(sessionId, outputRoot)
  return summarizeSession(session)
}

export async function appendContentChatMessage(
  sessionId: string,
  text: string,
  options: { model: string },
  dependencies: ContentChatServiceDependencies
) {
  const result = await appendDiscussionMessage(sessionId, text, options, dependencies)
  return summarizeSession(result.session)
}

export async function requestChatRevisionForApp(
  sessionId: string,
  options: { instruction?: string; model: string },
  dependencies: ContentChatServiceDependencies
) {
  const result = await requestContentChatRevision(sessionId, options, dependencies)
  return summarizeSession(result.session)
}

export async function applyChatRevision(
  sessionId: string,
  dependencies: ContentChatServiceDependencies
) {
  const session = await applyContentChatRevision(sessionId, dependencies)
  return summarizeSession(session)
}

function summarizeSession(session: Awaited<ReturnType<typeof loadContentChatSession>>) {
  return {
    id: session.id,
    contextType: session.contextType,
    contextRef: session.contextRef,
    schemaName: session.schemaName,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    revisionCount: session.revisions.length,
    latestRevision: session.revisions.at(-1)
      ? {
          id: session.revisions.at(-1)!.id,
          validationStatus: session.revisions.at(-1)!.validationStatus,
          validationErrors: session.revisions.at(-1)!.validationErrors,
          appliedAt: session.revisions.at(-1)!.appliedAt,
          diff: session.revisions.at(-1)!.diff,
          hasPatch: Boolean(session.revisions.at(-1)!.patch)
        }
      : null,
    messages: session.messages,
    sourceJson: session.sourceJson
  }
}

export type { RuntimeConfig, Calendar }

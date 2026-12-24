import type { Calendar } from "../../domain/calendar.js"
import {
  getPostById
} from "../calendar/calendar-service.js"
import {
  getContentOutputPaths,
  readContentPackage,
  writeJsonFile
} from "./content-storage.js"

/** Marks an authored content package as complete without changing its content. */
export async function markContentAsGenerated(
  calendar: Calendar,
  postId: string,
  outputRoot: string,
  now = new Date()
) {
  const post = getPostById(calendar, postId)
  const contentPath = getContentOutputPaths(outputRoot, post).contentPath
  const content = await readContentPackage(contentPath)
  const updatedContent = {
    ...content,
    metadata: {
      ...content.metadata,
      generated_at: now.toISOString(),
      model: "manual"
    }
  }

  await writeJsonFile(contentPath, updatedContent)
  return updatedContent
}

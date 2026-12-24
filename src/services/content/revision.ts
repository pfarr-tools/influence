import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, normalize, relative } from "node:path"

import type { ContentPackage } from "../../domain/content.js"
import { pathExists } from "./content-storage.js"

/** Semantic revision hash independent from editorial status and QA flags. */
export function computeContentRevision(content: ContentPackage): string {
  return createHash("sha256")
    .update(JSON.stringify(sortJsonValue(revisionMaterial(content))))
    .digest("hex")
}

/** SHA-256 digest for a file on disk. */
export async function computeFileDigest(path: string): Promise<string> {
  const bytes = await readFile(path)
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Binds QA and publication approval to both the semantic content revision and
 * the bytes of every referenced asset/media file.
 */
export async function computeContentFingerprint(
  content: ContentPackage,
  baseDir: string
): Promise<{ contentRevision: string; filesDigest: string }> {
  const assetDigests: Array<{ path: string; sha256: string }> = []
  for (const assetPath of [...new Set(content.metadata.assets)].sort()) {
    const normalized = normalize(assetPath).replaceAll("\\", "/")
    if (normalized.startsWith("..") || normalized.includes("/../") || normalized.includes("..\\")) {
      assetDigests.push({ path: assetPath, sha256: "invalid-path" })
      continue
    }
    const absolutePath = join(baseDir, normalized)
    const rel = relative(baseDir, absolutePath)
    if (rel.startsWith("..") || rel.includes("..")) {
      assetDigests.push({ path: assetPath, sha256: "invalid-path" })
      continue
    }
    if (!(await pathExists(absolutePath))) {
      assetDigests.push({ path: assetPath, sha256: "missing" })
      continue
    }
    assetDigests.push({ path: assetPath, sha256: await computeFileDigest(absolutePath) })
  }
  const filesDigest = createHash("sha256")
    .update(JSON.stringify(assetDigests))
    .digest("hex")
  return { contentRevision: computeContentRevision(content), filesDigest }
}

export function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortJsonValue(entry)])
    )
  }
  return value
}

function revisionMaterial(content: ContentPackage): unknown {
  const {
    status: _status,
    qa: _qa,
    metadata: metadata,
    ...rest
  } = content as ContentPackage & Record<string, unknown>
  const {
    generated_at: _generatedAt,
    model: _model,
    prompt_version: _promptVersion,
    ...metadataRest
  } = metadata
  return {
    ...rest,
    metadata: metadataRest
  }
}

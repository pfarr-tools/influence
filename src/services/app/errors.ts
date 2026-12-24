import { ZodError } from "zod"

export type DomainErrorCode =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "approval_required"
  | "permission_denied"
  | "precondition_failed"
  | "unsupported"
  | "rate_limited"
  | "internal_error"

/** Stable domain error used across CLI, MCP, review API, and workers. */
export class DomainError extends Error {
  constructor(
    public readonly code: DomainErrorCode,
    message: string,
    public readonly details?: unknown,
    public readonly httpStatus = httpStatusFor(code)
  ) {
    super(message)
    this.name = "DomainError"
  }
}

function httpStatusFor(code: DomainErrorCode): number {
  switch (code) {
    case "invalid_input":
      return 400
    case "permission_denied":
      return 403
    case "not_found":
      return 404
    case "conflict":
      return 409
    case "approval_required":
      return 409
    case "precondition_failed":
      return 412
    case "unsupported":
      return 422
    case "rate_limited":
      return 429
    default:
      return 500
  }
}

export function invalidInput(message: string, details?: unknown): DomainError {
  return new DomainError("invalid_input", message, details)
}

export function notFound(message: string, details?: unknown): DomainError {
  return new DomainError("not_found", message, details)
}

export function conflict(message: string, details?: unknown): DomainError {
  return new DomainError("conflict", message, details)
}

export function approvalRequired(message: string, details?: unknown): DomainError {
  return new DomainError("approval_required", message, details)
}

export function permissionDenied(message: string, details?: unknown): DomainError {
  return new DomainError("permission_denied", message, details)
}

export function preconditionFailed(message: string, details?: unknown): DomainError {
  return new DomainError("precondition_failed", message, details)
}

export function unsupported(message: string, details?: unknown): DomainError {
  return new DomainError("unsupported", message, details)
}

/** Converts Zod and filesystem errors into stable domain errors. */
export function toDomainError(error: unknown): DomainError {
  if (error instanceof DomainError) return error
  if (error instanceof ZodError) {
    const issues = error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message
    }))
    return invalidInput(
      `Validation failed: ${issues.map((issue) => `${issue.path || "<root>"}: ${issue.message}`).join("; ")}`,
      issues
    )
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/not found|No post found|No week found|existiert nicht|nicht gefunden/i.test(message)) {
    return new DomainError("not_found", message)
  }
  if (/already exists|bereits vorhanden|cluded|collision|conflict|geändert|veraltet|stale/i.test(message)) {
    return new DomainError("conflict", message)
  }
  if (/freigegeben|approved|approval|QA/i.test(message)) {
    return new DomainError("approval_required", message)
  }
  return new DomainError("internal_error", message)
}

/** Removes credentials, absolute paths, and sensitive query parameters from messages. */
export function redactMessage(message: string): string {
  return message
    .replace(/(?:\/(?:home|Users|root|var|opt|srv|tmp|app|mnt)\/[^\s"'`]+)/g, "<local-path>")
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "<local-path>")
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, "https://***:***@")
    .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, "$1***")
    .replace(/((?:token|password|secret|api[_-]?key|access[_-]?token)\s*[=:]\s*)\S+/gi, "$1***")
    .slice(0, 1000)
}

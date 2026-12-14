export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 409,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = "DomainError"
  }
}

/** 422 with per-field messages, in the same shape the zod filter produces. */
export class ValidationError extends DomainError {
  constructor(issues: { path: string; message: string }[]) {
    super("validation_error", "Request failed validation", 422, issues)
    this.name = "ValidationError"
  }
}

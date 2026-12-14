export interface PgErrorInfo {
  code?: string
  constraint?: string
  message?: string
}

/**
 * Drizzle wraps driver errors (`DrizzleQueryError.cause`), so the SQLSTATE can
 * be one or two levels down. Walk the cause chain and return the first thing
 * that looks like a Postgres error.
 */
export function pgErrorOf(error: unknown): PgErrorInfo | null {
  let cursor: unknown = error
  for (let depth = 0; depth < 5 && cursor && typeof cursor === "object"; depth++) {
    const candidate = cursor as { code?: unknown; constraint_name?: unknown; constraint?: unknown; message?: unknown; cause?: unknown }
    if (typeof candidate.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return {
        code: candidate.code,
        constraint: String(candidate.constraint_name ?? candidate.constraint ?? "") || undefined,
        message: typeof candidate.message === "string" ? candidate.message : undefined,
      }
    }
    cursor = candidate.cause
  }
  return null
}

/** 23P01: an EXCLUDE constraint rejected the row (the database's double-booking guard). */
export const isExclusionViolation = (e: unknown) => pgErrorOf(e)?.code === "23P01"
/** 23505: a UNIQUE index rejected the row. */
export const isUniqueViolation = (e: unknown) => pgErrorOf(e)?.code === "23505"
/** 40P01 deadlock_detected / 40001 serialization_failure: safe to rerun the whole transaction. */
export const isRetryable = (e: unknown) => {
  const code = pgErrorOf(e)?.code
  return code === "40P01" || code === "40001"
}

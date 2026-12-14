import type { Database } from "@pms/db"
import { isRetryable } from "./pg-errors"

/** The handle drizzle passes to `db.transaction(async (tx) => ...)`. */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]

const MAX_ATTEMPTS = 4

/**
 * Run `fn` in one transaction. If Postgres aborts it as a deadlock victim or a
 * serialization failure, nothing was committed, so the whole callback is simply
 * run again. Any other error propagates (and rolls the transaction back).
 *
 * `fn` must therefore be free of side effects outside the database.
 */
export async function runInTransaction<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(fn)
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt + Math.random() * 20))
    }
  }
}

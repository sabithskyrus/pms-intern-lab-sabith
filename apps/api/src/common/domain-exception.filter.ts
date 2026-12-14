import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from "@nestjs/common"
import type { FastifyReply } from "fastify"
import { ZodError } from "zod"
import { DomainError } from "./domain-error"
import { pgErrorOf } from "./pg-errors"

@Catch()
export class DomainExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(DomainExceptionFilter.name)

  catch(exception: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>()

    if (exception instanceof ZodError) {
      return reply.status(422).send({
        error: "validation_error",
        message: "Request failed validation",
        details: exception.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      })
    }

    if (exception instanceof DomainError) {
      return reply.status(exception.status).send({
        error: exception.code,
        message: exception.message,
        details: exception.details,
      })
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus()
      const response = exception.getResponse()
      return reply.status(status).send(
        typeof response === "string"
          ? { error: "http_error", message: response }
          : { error: "http_error", ...(response as object) },
      )
    }

    // Fastify's own errors (malformed JSON, payload too large, ...) carry a 4xx statusCode.
    const fastifyStatus = (exception as { statusCode?: unknown })?.statusCode
    if (typeof fastifyStatus === "number" && fastifyStatus >= 400 && fastifyStatus < 500) {
      return reply.status(fastifyStatus === 400 ? 422 : fastifyStatus).send({
        error: fastifyStatus === 400 ? "validation_error" : "http_error",
        message: (exception as Error).message,
      })
    }

    // Last line of defence. The services map expected conflicts themselves; this only
    // keeps a constraint that fired anyway from turning into a 500 for the guest.
    const pg = pgErrorOf(exception)
    if (pg?.code === "23P01") {
      const blocked = pg.constraint === "room_blocks_no_overlap"
      return reply.status(409).send({
        error: blocked ? "room_blocked" : "room_unavailable",
        message: blocked ? "Room is already blocked for those dates" : "Room is not available for those dates",
      })
    }
    if (pg?.code === "22007" || pg?.code === "22008" || pg?.code === "22P02") {
      return reply.status(422).send({ error: "validation_error", message: "Malformed value in request" })
    }
    this.logger.error(`unhandled ${pg?.code ?? "error"} ${pg?.constraint ?? ""}: ${pg?.message ?? String(exception)}`)

    return reply.status(500).send({
      error: "internal_error",
      message: "Unexpected server error",
    })
  }
}

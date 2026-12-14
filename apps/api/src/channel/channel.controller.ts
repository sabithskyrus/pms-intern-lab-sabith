import { Controller, Headers, Inject, Param, Post, Req, Res } from "@nestjs/common"
import type { FastifyReply, FastifyRequest } from "fastify"
import { channelEvent } from "@pms/contracts"
import { verifySignature } from "../common/signature"
import { ChannelService } from "./channel.service"

/** Reject signed requests whose timestamp is further than this from now (replay window). */
const MAX_CLOCK_SKEW_SECONDS = 10 * 60

function webhookSecret(): string {
  const secret = process.env.CHANNEL_WEBHOOK_SECRET ?? (process.env.NODE_ENV === "production" ? "" : "dev-shared-secret")
  return secret
}

@Controller("webhooks")
export class ChannelController {
  constructor(@Inject(ChannelService) private readonly channel: ChannelService) {}

  @Post("channel/:code")
  async inbound(
    @Param("code") code: string,
    @Headers("x-channel-timestamp") timestamp: string | undefined,
    @Headers("x-channel-signature") signature: string | undefined,
    @Req() request: FastifyRequest & { rawBody?: string },
    @Res() reply: FastifyReply,
  ) {
    // 1. Authenticate before looking at the content. The HMAC covers the bytes as received,
    //    which is why they are captured raw (see ChannelModule) instead of re-serialised.
    const secret = webhookSecret()
    const raw = request.rawBody
    const skew = Math.abs(Date.now() / 1000 - Number(timestamp))
    const authentic =
      secret !== "" &&
      typeof raw === "string" &&
      typeof timestamp === "string" &&
      Number.isFinite(skew) &&
      skew <= MAX_CLOCK_SKEW_SECONDS &&
      verifySignature(secret, timestamp, raw, signature)
    if (!authentic) return reply.status(401).send({ error: "invalid_signature" })

    // 2. Only now parse (zod errors become 422 through the exception filter).
    const event = channelEvent.parse(request.body)

    const result = await this.channel.ingest(code, event)
    return reply.status(result.status).send(result.body)
  }
}

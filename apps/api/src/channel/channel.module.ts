import { Inject, Module, type OnModuleInit } from "@nestjs/common"
import { HttpAdapterHost } from "@nestjs/core"
import { Readable } from "node:stream"
import type { FastifyInstance } from "fastify"
import { BookingsModule } from "../bookings/bookings.module"
import { ChannelController } from "./channel.controller"
import { ChannelService } from "./channel.service"

@Module({
  imports: [BookingsModule],
  controllers: [ChannelController],
  providers: [ChannelService],
})
export class ChannelModule implements OnModuleInit {
  constructor(@Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost) {}

  /**
   * Webhook signatures are computed over the exact bytes the OTA sent. Once Fastify has
   * parsed the JSON those bytes are gone, and re-serialising is not guaranteed to
   * reproduce them (whitespace, key order, number formatting). So for /webhooks/* only, a
   * preParsing hook reads the stream, keeps the raw string on the request, and hands
   * Fastify an identical stream to parse. Doing it here, rather than in main.ts, means it
   * also applies to any app that boots AppModule, e.g. the in-process tests.
   */
  onModuleInit() {
    const fastify = this.adapterHost.httpAdapter.getInstance() as FastifyInstance
    fastify.addHook("preParsing", async (request, _reply, payload) => {
      if (!request.url.startsWith("/webhooks/")) return payload
      const chunks: Buffer[] = []
      for await (const chunk of payload) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks)
      ;(request as { rawBody?: string }).rawBody = raw.toString("utf8")
      const replay = Readable.from([raw]) as Readable & { receivedEncodedLength?: number }
      replay.receivedEncodedLength = raw.length
      return replay
    })
  }
}

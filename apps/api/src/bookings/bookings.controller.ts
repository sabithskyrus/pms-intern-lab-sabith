import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query } from "@nestjs/common"
import {
  availabilityQuery,
  createBlockInput,
  createBookingInput,
  listBookingsQuery,
  transitionInput,
} from "@pms/contracts"
import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"
import { RoomBlocksService } from "./room-blocks.service"

/**
 * Controllers parse the *shape* of the request (zod -> 422 on failure, via the exception
 * filter). Everything that needs the database or the property's local date (stay rules,
 * conflicts, 404s) happens in the services, inside their transactions.
 */
@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
    @Inject(RoomBlocksService) private readonly blocks: RoomBlocksService,
  ) {}

  @Post("bookings")
  async create(@Body() body: unknown, @Headers("idempotency-key") idempotencyKey?: string) {
    const input = createBookingInput.parse(body)
    return this.bookings.createBooking(input, idempotencyKey?.trim() || undefined)
  }

  @Post("bookings/:id/:action")
  @HttpCode(200)
  async action(@Param("id") id: string, @Param("action") action: string, @Body() body: unknown) {
    const { reason } = transitionInput.parse(body ?? {})
    return this.bookings.act(id, action, reason)
  }

  @Post("room-blocks")
  async createBlock(@Body() body: unknown) {
    return this.blocks.create(createBlockInput.parse(body))
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("bookings/:id")
  async get(@Param("id") id: string) {
    return this.bookings.getById(id)
  }

  @Get("bookings/:id/events")
  async events(@Param("id") id: string) {
    return this.bookings.eventsFor(id)
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}

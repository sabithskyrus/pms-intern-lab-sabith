import { Module } from "@nestjs/common"
import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"
import { BookingsController } from "./bookings.controller"
import { RoomBlocksService } from "./room-blocks.service"

@Module({
  controllers: [BookingsController],
  providers: [BookingService, AvailabilityService, RoomBlocksService],
  exports: [BookingService],
})
export class BookingsModule {}

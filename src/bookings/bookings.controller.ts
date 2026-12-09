import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BookingsService } from './bookings.service';
import { DisputesService } from './disputes.service';
import { CreateBookingDto, CreateReviewDto, OpenDisputeDto, UpdateBookingStatusDto } from './dto/booking.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

@ApiTags('Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('bookings')
export class BookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly disputes: DisputesService,
  ) {}

  @Post()
  @Roles('buyer')
  @ApiOperation({ summary: 'Request a booking (buyer). The price is an offer until the worker accepts.' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateBookingDto) {
    return this.bookings.create(user.userId, dto);
  }

  @Get('buyer')
  @Roles('buyer')
  getBuyerBookings(@CurrentUser() user: AuthUser) {
    return this.bookings.findByBuyer(user.userId);
  }

  @Get('worker')
  @Roles('worker')
  getWorkerBookings(@CurrentUser() user: AuthUser) {
    return this.bookings.findByWorker(user.userId);
  }

  @Get(':id')
  getOne(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.bookings.findOne(id, user);
  }

  @Patch(':id/status')
  @Roles('buyer', 'worker')
  @ApiOperation({ summary: 'Move a booking along its lifecycle (server-enforced state machine)' })
  updateStatus(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body() dto: UpdateBookingStatusDto) {
    return this.bookings.updateStatus(id, dto.status, user, dto.reason);
  }

  @Post(':id/dispute')
  @Roles('buyer', 'worker')
  @ApiOperation({ summary: 'Open a dispute — freezes the escrow until an admin rules' })
  dispute(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body() dto: OpenDisputeDto) {
    return this.disputes.open(id, user, dto.reason);
  }

  @Post(':id/review')
  @Roles('buyer', 'worker')
  review(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body() dto: CreateReviewDto) {
    return this.bookings.review(id, user, dto);
  }
}

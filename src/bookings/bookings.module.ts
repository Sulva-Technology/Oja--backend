import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AccessGuard, AuthUser, CurrentUser, JwtAuthGuard, Roles, VerifiedEmail } from '../auth/guards';
import { CancelDto, CreateBookingDto, DisputeDto, DisputeMessageDto, ReviewDto } from './bookings.dto';
import { BookingsService } from './bookings.service';

@ApiTags('Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard)
@Roles('buyer', 'worker')
@Controller('bookings')
export class BookingsController {
  constructor(private bookings: BookingsService) {}

  @Roles('buyer') @VerifiedEmail() @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateBookingDto) {
    return this.bookings.create(user.id, dto);
  }

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.bookings.list(user);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.get(id, user.id);
  }

  @Roles('buyer') @Post(':id/checkout') @HttpCode(200)
  checkout(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.checkout(id, user.id);
  }

  @Roles('buyer') @Post(':id/sync') @HttpCode(200)
  sync(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.sync(id, user.id);
  }

  @Roles('worker') @Post(':id/accept') @HttpCode(200)
  accept(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.accept(id, user.id);
  }

  @Roles('worker') @Post(':id/decline') @HttpCode(200)
  decline(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.decline(id, user.id);
  }

  @Roles('worker') @Post(':id/deliver') @HttpCode(200)
  deliver(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.deliver(id, user.id);
  }

  @Roles('buyer') @Post(':id/approve') @HttpCode(200)
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.approve(id, user.id);
  }

  @Post(':id/cancel') @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelDto) {
    return this.bookings.cancel(id, user.id, dto.reason);
  }

  @Post(':id/dispute') @HttpCode(200)
  dispute(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DisputeDto) {
    return this.bookings.dispute(id, user.id, dto);
  }

  @Post(':id/dispute/messages') @HttpCode(200)
  disputeMessage(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DisputeMessageDto) {
    return this.bookings.disputeMessage(id, user.id, dto.content);
  }

  @Post(':id/review') @HttpCode(200)
  review(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewDto) {
    return this.bookings.review(id, user.id, dto);
  }
}

@Module({ controllers: [BookingsController], providers: [BookingsService], exports: [BookingsService] })
export class BookingsModule {}

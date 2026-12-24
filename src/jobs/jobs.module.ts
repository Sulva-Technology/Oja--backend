import { Body, Controller, Delete, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AccessGuard, AuthUser, CurrentUser, JwtAuthGuard, Roles, VerifiedEmail } from '../auth/guards';
import { BookingsModule } from '../bookings/bookings.module';
import { ApplyDto, CreateJobDto } from './jobs.dto';
import { JobsService } from './jobs.service';

@ApiTags('Jobs')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard)
@Controller('jobs')
export class JobsController {
  constructor(private jobs: JobsService) {}

  @Roles('buyer') @VerifiedEmail() @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateJobDto) {
    return this.jobs.create(user.id, dto);
  }

  @Roles('worker') @Get()
  open(@CurrentUser() user: AuthUser) {
    return this.jobs.open(user.id);
  }

  @Roles('buyer') @Get('my')
  mine(@CurrentUser() user: AuthUser) {
    return this.jobs.mine(user.id);
  }

  @Roles('worker') @VerifiedEmail() @Post(':id/apply')
  apply(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ApplyDto) {
    return this.jobs.apply(id, user.id, dto);
  }

  @Roles('worker') @Delete(':id/apply')
  withdraw(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.jobs.withdraw(id, user.id);
  }

  @Roles('buyer') @VerifiedEmail() @Post(':id/applications/:applicationId/accept') @HttpCode(200)
  accept(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('applicationId', ParseUUIDPipe) applicationId: string,
  ) {
    return this.jobs.accept(id, applicationId, user.id);
  }

  @Roles('buyer') @Post(':id/applications/:applicationId/reject') @HttpCode(200)
  reject(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('applicationId', ParseUUIDPipe) applicationId: string,
  ) {
    return this.jobs.reject(id, applicationId, user.id);
  }

  @Roles('buyer') @Post(':id/close') @HttpCode(200)
  close(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.jobs.close(id, user.id);
  }
}

@Module({ imports: [BookingsModule], controllers: [JobsController], providers: [JobsService] })
export class JobsModule {}

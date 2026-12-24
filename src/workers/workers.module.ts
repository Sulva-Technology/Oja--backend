import {
  Body, Controller, Delete, Get, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AccessGuard, AuthUser, CurrentUser, JwtAuthGuard, OptionalAuthGuard, Roles, VerifiedEmail } from '../auth/guards';
import { PrismaService } from '../prisma/prisma.service';
import {
  PortfolioDto, SearchWorkersQuery, ServiceDto, TimeOffDto, UpdateServiceDto, UpdateWorkerDto, VerificationDto,
} from './workers.dto';
import { WorkersService } from './workers.service';

@ApiTags('Workers')
@Controller('workers')
export class WorkersController {
  constructor(private workers: WorkersService, private prisma: PrismaService) {}

  @UseGuards(OptionalAuthGuard)
  @Get()
  search(@Query() query: SearchWorkersQuery, @CurrentUser() viewer: AuthUser | null) {
    return this.workers.search(query, viewer?.id);
  }

  /** Real totals for the public website. */
  @Get('stats')
  async stats() {
    const [workers, completedJobs, rating] = await Promise.all([
      this.prisma.workerProfile.count({ where: { verificationStatus: 'approved', user: { status: 'active' } } }),
      this.prisma.booking.count({ where: { status: 'completed' } }),
      this.prisma.review.aggregate({ where: { removedAt: null, subject: { role: 'worker' } }, _avg: { rating: true }, _count: true }),
    ]);
    return { workers, completedJobs, ratingAvg: rating._avg.rating, ratingCount: rating._count };
  }

  @Get(':id')
  profile(@Param('id', ParseUUIDPipe) id: string) {
    return this.workers.publicProfile(id);
  }
}

@ApiTags('Worker portal')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard)
@Roles('worker')
@Controller('worker')
export class WorkerSelfController {
  constructor(private workers: WorkersService) {}

  @Get('dashboard')
  dashboard(@CurrentUser() user: AuthUser) {
    return this.workers.dashboard(user.id);
  }

  @Get('earnings')
  earnings(@CurrentUser() user: AuthUser) {
    return this.workers.earnings(user.id);
  }

  @Get('profile')
  mine(@CurrentUser() user: AuthUser) {
    return this.workers.mine(user.id);
  }

  @Patch('profile')
  update(@CurrentUser() user: AuthUser, @Body() dto: UpdateWorkerDto) {
    return this.workers.update(user.id, dto);
  }

  @VerifiedEmail()
  @Post('verification') @HttpCode(200)
  verification(@CurrentUser() user: AuthUser, @Body() dto: VerificationDto) {
    return this.workers.submitVerification(user.id, dto.fileId);
  }

  @Post('services')
  addService(@CurrentUser() user: AuthUser, @Body() dto: ServiceDto) {
    return this.workers.addService(user.id, dto);
  }

  @Patch('services/:id')
  updateService(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateServiceDto) {
    return this.workers.updateService(user.id, id, dto);
  }

  @Delete('services/:id')
  removeService(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.workers.removeService(user.id, id);
  }

  @Post('portfolio')
  addPortfolio(@CurrentUser() user: AuthUser, @Body() dto: PortfolioDto) {
    return this.workers.addPortfolio(user.id, dto);
  }

  @Delete('portfolio/:id')
  removePortfolio(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.workers.removePortfolio(user.id, id);
  }

  @Get('time-off')
  timeOff(@CurrentUser() user: AuthUser) {
    return this.workers.timeOff(user.id);
  }

  @Post('time-off')
  addTimeOff(@CurrentUser() user: AuthUser, @Body() dto: TimeOffDto) {
    return this.workers.addTimeOff(user.id, dto);
  }

  @Delete('time-off/:id')
  removeTimeOff(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.workers.removeTimeOff(user.id, id);
  }
}

@Module({ controllers: [WorkersController, WorkerSelfController], providers: [WorkersService], exports: [WorkersService] })
export class WorkersModule {}

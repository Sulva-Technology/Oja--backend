import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JobsService } from './jobs.service';
import { ApplyDto, CreateJobDto, ListJobsDto, UpdateApplicationDto } from './dto/jobs.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

@ApiTags('Jobs')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Post()
  @Roles('buyer')
  @ApiOperation({ summary: 'Post a job for workers to apply to (buyer)' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateJobDto) {
    return this.jobs.create(user.userId, dto);
  }

  @Get()
  @Roles('worker')
  @ApiOperation({ summary: 'Browse open jobs (worker)' })
  listOpen(@CurrentUser() user: AuthUser, @Query() q: ListJobsDto) {
    return this.jobs.listOpen(user.userId, q);
  }

  @Get('my')
  @Roles('buyer')
  @ApiOperation({ summary: 'My posted jobs with applicants (buyer)' })
  listMine(@CurrentUser() user: AuthUser) {
    return this.jobs.listMine(user.userId);
  }

  @Get('applications/mine')
  @Roles('worker')
  myApplications(@CurrentUser() user: AuthUser) {
    return this.jobs.myApplications(user.userId);
  }

  @Post(':id/apply')
  @Roles('worker')
  apply(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body() dto: ApplyDto) {
    return this.jobs.apply(id, user.userId, dto);
  }

  @Patch(':id/applications/:appId')
  @Roles('buyer')
  @ApiOperation({ summary: 'Accept (creates the booking) or reject an application' })
  updateApplication(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('appId', ParseUUIDPipe) appId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateApplicationDto,
  ) {
    return this.jobs.updateApplication(id, appId, user.userId, dto.status);
  }

  @Patch(':id/close')
  @Roles('buyer')
  close(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.jobs.close(id, user.userId);
  }
}

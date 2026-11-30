import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { JobsService } from './jobs.service';

@Controller('jobs')
export class JobsController {
  constructor(private readonly jobsService: JobsService) {}

  @Post()
  create(
    @Body()
    body: {
      buyerId?: string;
      buyerName?: string;
      title: string;
      category: string;
      location: string;
      budget?: number;
      scheduledDate?: string;
      description?: string;
    },
  ) {
    return this.jobsService.create(body);
  }

  @Get()
  findAllOpen() {
    return this.jobsService.findAllOpen();
  }

  @Get('my')
  findByBuyer(@Query('buyerId') buyerId?: string) {
    return this.jobsService.findByBuyer(buyerId);
  }

  @Post(':id/apply')
  apply(
    @Param('id') id: string,
    @Body()
    body: {
      workerId?: string;
      workerName: string;
      workerEmail?: string;
      message: string;
      proposedBudget?: number;
    },
  ) {
    return this.jobsService.apply(id, body);
  }

  @Patch(':id/applications/:appId')
  updateApplicationStatus(
    @Param('id') id: string,
    @Param('appId') appId: string,
    @Body() body: { status: 'accepted' | 'rejected' },
  ) {
    return this.jobsService.updateApplicationStatus(id, appId, body.status);
  }
}

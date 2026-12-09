import { Controller, Get, Param, ParseUUIDPipe, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ListWorkersDto, MAX_DOCUMENT_BYTES, WorkersService } from './workers.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

@ApiTags('Workers')
@Controller('workers')
export class WorkersController {
  constructor(private readonly workers: WorkersService) {}

  @Get()
  @ApiOperation({ summary: 'Search verified workers (public)' })
  list(@Query() q: ListWorkersDto) {
    return this.workers.list(q);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('worker')
  @Post('me/verification')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload an ID/business document for verification (JPEG, PNG or PDF, ≤ 3 MB)' })
  @UseInterceptors(FileInterceptor('document', { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } }))
  submitVerification(@CurrentUser() user: AuthUser, @UploadedFile() file?: Express.Multer.File) {
    return this.workers.submitVerification(user.userId, file);
  }

  // Declared after `me/...` routes so "me" is never parsed as an id.
  @Get(':id')
  @ApiOperation({ summary: 'Public worker profile with recent reviews' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.workers.get(id);
  }
}

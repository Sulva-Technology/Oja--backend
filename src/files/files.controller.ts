import {
  Body, Controller, Get, Param, ParseUUIDPipe, Post, Res, StreamableFile, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn } from 'class-validator';
import type { Response } from 'express';
import { AuthUser, CurrentUser, JwtAuthGuard, OptionalAuthGuard } from '../auth/guards';
import { FilesService, MAX_FILE_BYTES } from './files.service';

class UploadDto {
  @IsIn(['avatar', 'portfolio', 'verification']) kind!: 'avatar' | 'portfolio' | 'verification';
}

@ApiTags('Files')
@Controller('files')
export class FilesController {
  constructor(private files: FilesService) {}

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES, files: 1 } }))
  upload(@CurrentUser() user: AuthUser, @Body() dto: UploadDto, @UploadedFile() file?: Express.Multer.File) {
    return this.files.save(user.id, dto.kind, file);
  }

  @UseGuards(OptionalAuthGuard)
  @Get(':id')
  async read(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() viewer: AuthUser | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.files.read(id, viewer);
    res.set({
      'Content-Type': file.mimeType,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': file.kind === 'verification' ? 'private, no-store' : 'public, max-age=31536000, immutable',
    });
    return new StreamableFile(file.data);
  }
}

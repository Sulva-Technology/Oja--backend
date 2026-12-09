import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UsersService } from './users.service';
import { ReportUserDto, UpdateMeDto, UpdateNotificationPreferenceDto } from './dto/users.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

@ApiTags('Users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('me')
  @ApiOperation({ summary: 'My profile (including worker profile & verification status)' })
  me(@CurrentUser() user: AuthUser) {
    return this.users.getMe(user.userId);
  }

  @Patch('me')
  @ApiOperation({ summary: 'Update my profile (workers: skills, bio, pricing, categories…)' })
  updateMe(@CurrentUser() user: AuthUser, @Body() dto: UpdateMeDto) {
    return this.users.updateMe(user.userId, user.role, dto);
  }

  @Get('me/notification-preferences')
  getNotificationPreferences(@CurrentUser() user: AuthUser) {
    return this.users.getNotificationPreferences(user.userId);
  }

  @Patch('me/notification-preferences')
  updateNotificationPreference(@CurrentUser() user: AuthUser, @Body() dto: UpdateNotificationPreferenceDto) {
    return this.users.updateNotificationPreference(user.userId, dto);
  }

  @Get('me/blocked')
  listBlocked(@CurrentUser() user: AuthUser) {
    return this.users.listBlocked(user.userId);
  }

  @Get('me/export')
  @ApiOperation({ summary: 'Download a copy of my data' })
  exportData(@CurrentUser() user: AuthUser) {
    return this.users.exportData(user.userId);
  }

  @Patch('me/deactivate')
  deactivate(@CurrentUser() user: AuthUser) {
    return this.users.deactivate(user.userId);
  }

  @Delete('me')
  @HttpCode(200)
  @ApiOperation({ summary: 'Permanently delete my account (erases personal data)' })
  deleteAccount(@CurrentUser() user: AuthUser) {
    return this.users.deleteAccount(user.userId);
  }

  @Post(':id/report')
  @HttpCode(201)
  reportUser(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body() dto: ReportUserDto) {
    return this.users.reportUser(user.userId, id, dto);
  }

  @Post(':id/block')
  @HttpCode(200)
  blockUser(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.users.blockUser(user.userId, id);
  }

  @Delete(':id/block')
  @HttpCode(200)
  unblockUser(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.users.unblockUser(user.userId, id);
  }
}

import { Body, Controller, Get, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn } from 'class-validator';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/guards';
import { EVENT_TYPES, EventType, NotificationsService } from './notifications.service';

class PreferenceDto {
  @IsIn(EVENT_TYPES) eventType!: EventType;
  @IsBoolean() email!: boolean;
}

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private notifications: NotificationsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.notifications.list(user.id);
  }

  @Post('read-all')
  readAll(@CurrentUser() user: AuthUser) {
    return this.notifications.markAllRead(user.id);
  }

  @Get('preferences')
  preferences(@CurrentUser() user: AuthUser) {
    return this.notifications.preferences(user.id);
  }

  @Patch('preferences')
  setPreference(@CurrentUser() user: AuthUser, @Body() dto: PreferenceDto) {
    return this.notifications.setPreference(user.id, dto.eventType, dto.email);
  }
}

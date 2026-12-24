import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsUUID } from 'class-validator';
import { AccessGuard, AuthUser, CurrentUser, JwtAuthGuard, Roles, VerifiedEmail } from '../auth/guards';
import { Text } from '../common/dto';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';

class StartDto {
  @IsUUID() userId!: string;
}
class SendDto {
  @Text(4000) content!: string;
}
class MessagesQuery {
  @IsOptional() @IsUUID() before?: string;
}

@ApiTags('Messages')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard)
@Roles('buyer', 'worker')
@Controller('conversations')
export class ChatController {
  constructor(private chat: ChatService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.chat.list(user.id);
  }

  @VerifiedEmail() @Post()
  start(@CurrentUser() user: AuthUser, @Body() dto: StartDto) {
    return this.chat.start(user, dto.userId);
  }

  @Get(':id/messages')
  messages(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() query: MessagesQuery) {
    return this.chat.messages(id, user.id, query.before);
  }

  @VerifiedEmail() @Throttle({ default: { limit: 60, ttl: 60_000 } }) @Post(':id/messages')
  send(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SendDto) {
    return this.chat.send(id, user, dto.content);
  }

  @Post(':id/read') @HttpCode(200)
  read(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.chat.markRead(id, user.id);
  }
}

@Module({ controllers: [ChatController], providers: [ChatService, ChatGateway] })
export class ChatModule {}

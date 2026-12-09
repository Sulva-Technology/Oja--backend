import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsString, IsUUID, MaxLength } from 'class-validator';
import { ChatService } from './chat.service';
import { ChatGateway } from './chat.gateway';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

class SendMessageDto {
  @ApiProperty() @IsUUID() receiverId!: string;
  @ApiProperty() @IsString() @MaxLength(2000) content!: string;
}

@ApiTags('Chat')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('chat')
export class ChatController {
  constructor(
    private readonly chat: ChatService,
    private readonly gateway: ChatGateway,
  ) {}

  @Get('conversations')
  @ApiOperation({ summary: 'My conversations with last message and unread count' })
  conversations(@CurrentUser() user: AuthUser) {
    return this.chat.conversations(user.userId);
  }

  @Get('conversations/:userId')
  @ApiOperation({ summary: 'Message history with one user (newest page; pass ?before=<ISO> for older)' })
  history(@CurrentUser() user: AuthUser, @Param('userId', ParseUUIDPipe) other: string, @Query('before') before?: string, @Query('limit') limit?: string) {
    return this.chat.history(user.userId, other, before, limit ? Number(limit) : undefined);
  }

  @Patch('conversations/:userId/read')
  markRead(@CurrentUser() user: AuthUser, @Param('userId', ParseUUIDPipe) other: string) {
    return this.chat.markRead(user.userId, other);
  }

  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  @Post('messages')
  @ApiOperation({ summary: 'Send a message (also pushed live over WebSocket to both participants)' })
  async send(@CurrentUser() user: AuthUser, @Body() dto: SendMessageDto) {
    const message = await this.chat.send(user.userId, dto.receiverId, dto.content);
    this.gateway.push(message);
    return message;
  }
}

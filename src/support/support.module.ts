import { Body, Controller, Get, Module, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/guards';
import { Text } from '../common/dto';
import { config } from '../config';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

class TicketDto {
  @Text(120, 3) subject!: string;
  @Text(4000, 10) message!: string;
}

@ApiTags('Support')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('support')
export class SupportController {
  constructor(private prisma: PrismaService, private mail: MailService) {}

  @Get()
  mine(@CurrentUser() user: AuthUser) {
    return this.prisma.supportTicket.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 20 });
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: TicketDto) {
    const ticket = await this.prisma.supportTicket.create({ data: { ...dto, userId: user.id } });
    if (config.supportEmail) {
      void this.mail.send(
        config.supportEmail,
        `Support: ${dto.subject.replace(/[\r\n]+/g, ' ')}`,
        `From ${user.name} (${user.role})\n${dto.message}`,
        { label: 'Open the support inbox', url: `${config.adminUrl}/support` },
      );
    }
    return ticket;
  }
}

@Module({ controllers: [SupportController] })
export class SupportModule {}

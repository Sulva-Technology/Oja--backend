import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ReferralsService } from './referrals.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AuthUser } from '../auth/auth.types';

@ApiTags('Referrals')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('buyer', 'worker')
@Controller('referrals')
export class ReferralsController {
  constructor(private readonly referrals: ReferralsService) {}

  @Post('generate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get (or create) my referral code' })
  generate(@CurrentUser() user: AuthUser) {
    return this.referrals.generateCode(user.userId);
  }

  @Get('me')
  @ApiOperation({ summary: 'My referral stats' })
  me(@CurrentUser() user: AuthUser) {
    return this.referrals.getMyReferrals(user.userId);
  }
}

import { Body, Controller, Delete, Get, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/guards';
import { DeleteAccountDto, ReportDto, UpdateMeDto } from './users.dto';
import { UsersService } from './users.service';

@ApiTags('Users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('users')
export class UsersController {
  constructor(private users: UsersService) {}

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.users.me(user.id);
  }

  @Patch('me')
  update(@CurrentUser() user: AuthUser, @Body() dto: UpdateMeDto) {
    return this.users.update(user.id, dto);
  }

  @Get('me/export')
  export(@CurrentUser() user: AuthUser) {
    return this.users.exportData(user.id);
  }

  @Post('me/deactivate') @HttpCode(200)
  deactivate(@CurrentUser() user: AuthUser) {
    return this.users.deactivate(user.id);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('me/delete') @HttpCode(200)
  remove(@CurrentUser() user: AuthUser, @Body() dto: DeleteAccountDto) {
    return this.users.remove(user, dto.password);
  }

  @Get('me/blocked')
  blocked(@CurrentUser() user: AuthUser) {
    return this.users.blocked(user.id);
  }

  @Post(':id/report')
  report(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body() dto: ReportDto) {
    return this.users.report(user.id, id, dto);
  }

  @Post(':id/block')
  block(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.users.block(user.id, id);
  }

  @Delete(':id/block')
  unblock(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.users.unblock(user.id, id);
  }
}

@Module({ controllers: [UsersController], providers: [UsersService] })
export class UsersModule {}

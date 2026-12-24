import { Body, Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  ChangePasswordDto, CodeDto, ForgotPasswordDto, LoginDto, RefreshDto, RegisterDto, ResetPasswordDto, TwoFactorLoginDto,
} from './auth.dto';
import { AuthService } from './auth.service';
import { AuthUser, CurrentUser, JwtAuthGuard } from './guards';

const Strict = () => Throttle({ default: { limit: 10, ttl: 60_000 } });

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService) {}

  @Strict() @Post('register') @HttpCode(201)
  register(@Body() dto: RegisterDto, @Headers('user-agent') agent?: string) {
    return this.auth.register(dto, agent);
  }

  @Strict() @Post('login') @HttpCode(200)
  login(@Body() dto: LoginDto, @Headers('user-agent') agent?: string) {
    return this.auth.login(dto.email, dto.password, agent);
  }

  @Strict() @Post('login/2fa') @HttpCode(200)
  loginWithTwoFactor(@Body() dto: TwoFactorLoginDto, @Headers('user-agent') agent?: string) {
    return this.auth.loginWithTwoFactor(dto.challenge, dto.code, agent);
  }

  @Post('refresh') @HttpCode(200)
  refresh(@Body() dto: RefreshDto) {
    return this.auth.refresh(dto.refreshToken);
  }

  @Strict() @Post('forgot-password') @HttpCode(200)
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.auth.forgotPassword(dto.email);
  }

  @Strict() @Post('reset-password') @HttpCode(200)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.auth.resetPassword(dto.email, dto.code, dto.newPassword);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Post('logout') @HttpCode(200)
  logout(@CurrentUser() user: AuthUser) {
    return this.auth.endSession(user.id, user.sessionId);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Strict() @Post('verify-email') @HttpCode(200)
  verifyEmail(@CurrentUser() user: AuthUser, @Body() dto: CodeDto) {
    return this.auth.verifyEmail(user.id, dto.code);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('resend-email-code') @HttpCode(200)
  resend(@CurrentUser() user: AuthUser) {
    return this.auth.resendEmailCode(user.id);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Strict() @Post('change-password') @HttpCode(200)
  changePassword(@CurrentUser() user: AuthUser, @Body() dto: ChangePasswordDto) {
    return this.auth.changePassword(user.id, user.sessionId, dto.currentPassword, dto.newPassword);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Get('sessions')
  sessions(@CurrentUser() user: AuthUser) {
    return this.auth.sessions(user.id, user.sessionId);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Delete('sessions/:id')
  endSession(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.auth.endSession(user.id, id);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Post('sessions/end-others') @HttpCode(200)
  endOthers(@CurrentUser() user: AuthUser) {
    return this.auth.endOtherSessions(user.id, user.sessionId);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Post('2fa/start') @HttpCode(200)
  startTwoFactor(@CurrentUser() user: AuthUser) {
    return this.auth.startTwoFactor(user.id);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Strict() @Post('2fa/confirm') @HttpCode(200)
  confirmTwoFactor(@CurrentUser() user: AuthUser, @Body() dto: CodeDto) {
    return this.auth.confirmTwoFactor(user.id, dto.code);
  }

  @ApiBearerAuth() @UseGuards(JwtAuthGuard) @Strict() @Post('2fa/disable') @HttpCode(200)
  disableTwoFactor(@CurrentUser() user: AuthUser, @Body() dto: CodeDto) {
    return this.auth.disableTwoFactor(user.id, dto.code);
  }
}

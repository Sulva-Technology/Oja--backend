import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as QRCode from 'qrcode';
import * as speakeasy from 'speakeasy';
import { randomToken, referralCode, safeEqual, sha256, sixDigitCode } from '../common/crypto';
import { config } from '../config';
import { MailService } from '../mail/mail.service';
import { RealtimeService } from '../notifications/realtime.service';
import { PrismaService } from '../prisma/prisma.service';
import { RegisterDto } from './auth.dto';
import type { AccessPayload } from './jwt.strategy';

const ACCESS_MINUTES = 15;
const SESSION_DAYS = 30;
const CODE_MINUTES = 15;
const MAX_CODE_ATTEMPTS = 5;
// Two tabs may refresh at the same moment; the replaced token stays good for this long.
const ROTATION_GRACE_MS = 60_000;

const inMinutes = (n: number) => new Date(Date.now() + n * 60_000);
const inDays = (n: number) => inMinutes(n * 24 * 60);

const HASH_COST = config.isTest ? 4 : 12;
// Compared against when the email is unknown, so response time does not reveal who has an account.
const DUMMY_HASH = bcrypt.hashSync('no-such-account', HASH_COST);

export const hashPassword = (password: string) => bcrypt.hash(password, HASH_COST);

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private mail: MailService,
    private realtime: RealtimeService,
  ) {}

  async register(dto: RegisterDto, userAgent?: string) {
    const code = sixDigitCode();
    const referrer = dto.referralCode
      ? await this.prisma.user.findUnique({ where: { referralCode: dto.referralCode.trim().toUpperCase() } })
      : null;
    let user: User;
    try {
      user = await this.prisma.user.create({
        data: {
          email: dto.email,
          name: dto.name,
          role: dto.role,
          passwordHash: await hashPassword(dto.password),
          referralCode: referralCode(),
          emailCodeHash: sha256(code),
          emailCodeExpires: inMinutes(CODE_MINUTES),
          workerProfile: dto.role === 'worker' ? { create: {} } : undefined,
          referredBy: referrer ? { create: { referrerId: referrer.id } } : undefined,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('An account with this email already exists');
      }
      throw e;
    }
    await this.sendEmailCode(user.email, code);
    return this.openSession(user, userAgent);
  }

  async login(email: string, password: string, userAgent?: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok || user.status === 'deleted') {
      throw new UnauthorizedException('Incorrect email or password');
    }
    if (user.status === 'suspended' || user.status === 'banned') {
      throw new UnauthorizedException('This account has been suspended. Please contact support.');
    }
    if (user.twoFactorEnabled) {
      const challenge = this.jwt.sign({ sub: user.id, use: '2fa' }, { expiresIn: '5m' });
      return { twoFactorRequired: true as const, challenge };
    }
    return this.openSession(user, userAgent);
  }

  async loginWithTwoFactor(challenge: string, code: string, userAgent?: string) {
    let payload: { sub: string; use: string };
    try {
      payload = this.jwt.verify(challenge);
    } catch {
      throw new UnauthorizedException('Sign-in timed out. Please start again.');
    }
    if (payload.use !== '2fa') throw new UnauthorizedException();
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: payload.sub } });
    if (!['active', 'deactivated'].includes(user.status)) throw new UnauthorizedException();
    if (!this.checkTotp(user, code)) throw new UnauthorizedException('Incorrect code');
    return this.openSession(user, userAgent);
  }

  private async openSession(user: User, userAgent?: string) {
    if (user.status === 'deactivated') {
      // Signing back in is how a person reactivates their own account.
      user = await this.prisma.user.update({ where: { id: user.id }, data: { status: 'active' } });
    }
    const secret = randomToken();
    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        tokenHash: sha256(secret),
        userAgent: userAgent?.slice(0, 300),
        expiresAt: inDays(SESSION_DAYS),
      },
    });
    return {
      twoFactorRequired: false as const,
      accessToken: this.accessToken(user.id, session.id),
      refreshToken: `${session.id}.${secret}`,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        emailVerified: Boolean(user.emailVerifiedAt),
      },
    };
  }

  private accessToken(userId: string, sessionId: string) {
    const payload: AccessPayload = { sub: userId, sid: sessionId, use: 'access' };
    return this.jwt.sign(payload, { expiresIn: `${ACCESS_MINUTES}m` });
  }

  async refresh(refreshToken: string) {
    const [id, secret] = refreshToken.split('.');
    const session = id && secret
      ? await this.prisma.session.findUnique({ where: { id }, include: { user: true } })
      : null;
    if (!session || session.expiresAt < new Date() || session.user.status !== 'active') {
      throw new UnauthorizedException('Please sign in again');
    }
    const hash = sha256(secret);

    if (safeEqual(hash, session.tokenHash)) {
      const next = randomToken();
      const rotated = await this.prisma.session.updateMany({
        where: { id, tokenHash: hash },
        data: {
          tokenHash: sha256(next),
          previousHash: hash,
          rotatedAt: new Date(),
          expiresAt: inDays(SESSION_DAYS),
        },
      });
      if (rotated.count === 1) {
        return { accessToken: this.accessToken(session.userId, id), refreshToken: `${id}.${next}` };
      }
      // Another tab rotated it in the same instant: give this one access without a new refresh token.
      return { accessToken: this.accessToken(session.userId, id), refreshToken: null };
    }

    const inGrace = Date.now() - session.rotatedAt.getTime() < ROTATION_GRACE_MS;
    if (session.previousHash && safeEqual(hash, session.previousHash) && inGrace) {
      return { accessToken: this.accessToken(session.userId, id), refreshToken: null };
    }
    // An old token being replayed means it leaked, so the whole session ends.
    await this.endSession(session.userId, id);
    throw new UnauthorizedException('Please sign in again');
  }

  async endSession(userId: string, sessionId: string) {
    await this.prisma.session.deleteMany({ where: { id: sessionId, userId } });
    this.realtime.disconnectSession(sessionId);
    return { message: 'Signed out' };
  }

  async endOtherSessions(userId: string, keepId?: string) {
    const others = await this.prisma.session.findMany({
      where: { userId, id: keepId ? { not: keepId } : undefined },
      select: { id: true },
    });
    await this.prisma.session.deleteMany({ where: { id: { in: others.map((s) => s.id) } } });
    others.forEach((s) => this.realtime.disconnectSession(s.id));
    return { message: 'Signed out of other devices' };
  }

  async sessions(userId: string, currentId: string) {
    const rows = await this.prisma.session.findMany({
      where: { userId, expiresAt: { gt: new Date() } },
      orderBy: { rotatedAt: 'desc' },
    });
    return rows.map((s) => ({
      id: s.id,
      userAgent: s.userAgent,
      createdAt: s.createdAt,
      lastUsedAt: s.rotatedAt,
      current: s.id === currentId,
    }));
  }

  // --- Email confirmation ---------------------------------------------------------------------

  private sendEmailCode(email: string, code: string) {
    return this.mail.send(
      email,
      `${code} is your Oja confirmation code`,
      `Enter this code to confirm your email address: ${code}\nIt expires in ${CODE_MINUTES} minutes.`,
    );
  }

  async resendEmailCode(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.emailVerifiedAt) return { message: 'Your email is already confirmed' };
    const code = sixDigitCode();
    await this.prisma.user.update({
      where: { id: userId },
      data: { emailCodeHash: sha256(code), emailCodeExpires: inMinutes(CODE_MINUTES), emailCodeAttempts: 0 },
    });
    await this.sendEmailCode(user.email, code);
    return { message: 'A new code is on its way' };
  }

  async verifyEmail(userId: string, code: string) {
    // The attempt is counted before the code is compared, so parallel guesses cannot beat the limit.
    const counted = await this.prisma.user.updateMany({
      where: {
        id: userId,
        emailCodeHash: { not: null },
        emailCodeExpires: { gt: new Date() },
        emailCodeAttempts: { lt: MAX_CODE_ATTEMPTS },
      },
      data: { emailCodeAttempts: { increment: 1 } },
    });
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.emailVerifiedAt) return { emailVerified: true };
    if (!counted.count) throw new BadRequestException('This code has expired. Request a new one.');
    if (!safeEqual(sha256(code), user.emailCodeHash!)) throw new BadRequestException('Incorrect code');
    await this.prisma.user.update({
      where: { id: userId },
      data: { emailVerifiedAt: new Date(), emailCodeHash: null, emailCodeExpires: null },
    });
    return { emailVerified: true };
  }

  // --- Passwords ------------------------------------------------------------------------------

  async forgotPassword(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (user && user.status !== 'deleted') {
      const code = sixDigitCode();
      await this.prisma.user.update({
        where: { id: user.id },
        data: { resetCodeHash: sha256(code), resetCodeExpires: inMinutes(CODE_MINUTES), resetCodeAttempts: 0 },
      });
      // Not awaited: waiting on the mail server would reveal that the account exists.
      void this.mail.send(
        email,
        `${code} is your Oja password reset code`,
        `Enter this code to choose a new password: ${code}\nIt expires in ${CODE_MINUTES} minutes. If you did not ask for it, you can ignore this email.`,
      );
    }
    return { message: 'If that account exists, a reset code has been sent.' };
  }

  async resetPassword(email: string, code: string, newPassword: string) {
    const invalid = () => new BadRequestException('That code is incorrect or has expired');
    const counted = await this.prisma.user.updateMany({
      where: {
        email,
        status: { not: 'deleted' },
        resetCodeHash: { not: null },
        resetCodeExpires: { gt: new Date() },
        resetCodeAttempts: { lt: MAX_CODE_ATTEMPTS },
      },
      data: { resetCodeAttempts: { increment: 1 } },
    });
    if (!counted.count) throw invalid();
    const user = await this.prisma.user.findUniqueOrThrow({ where: { email } });
    const hash = sha256(code);
    if (!user.resetCodeHash || !safeEqual(hash, user.resetCodeHash)) throw invalid();

    const done = await this.prisma.user.updateMany({
      where: { id: user.id, resetCodeHash: hash },
      data: {
        passwordHash: await hashPassword(newPassword),
        resetCodeHash: null,
        resetCodeExpires: null,
        // The code reached this inbox, which proves the address.
        emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
      },
    });
    if (!done.count) throw invalid();
    await this.endOtherSessions(user.id);
    return { message: 'Password changed. Please sign in.' };
  }

  async requirePassword(userId: string, password: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await bcrypt.compare(password, user.passwordHash))) {
      throw new BadRequestException('Your current password is incorrect');
    }
    return user;
  }

  async changePassword(userId: string, sessionId: string, current: string, next: string) {
    const user = await this.requirePassword(userId, current);
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(next) } });
    await this.endOtherSessions(userId, sessionId);
    await this.mail.send(user.email, 'Your Oja password was changed', 'If this was not you, reset your password right away.');
    return { message: 'Password changed' };
  }

  // --- Two-factor -----------------------------------------------------------------------------

  private checkTotp(user: User, code: string) {
    return Boolean(user.twoFactorSecret) && speakeasy.totp.verify({
      secret: user.twoFactorSecret!,
      encoding: 'base32',
      token: code,
      window: 1,
    });
  }

  async startTwoFactor(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.twoFactorEnabled) throw new BadRequestException('Two-factor sign-in is already on');
    const secret = speakeasy.generateSecret({ length: 20 });
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorSecret: secret.base32 } });
    const otpauth = speakeasy.otpauthURL({
      secret: secret.base32, encoding: 'base32', label: `Oja:${user.email}`, issuer: 'Oja',
    });
    return { secret: secret.base32, qrCode: await QRCode.toDataURL(otpauth) };
  }

  async confirmTwoFactor(userId: string, code: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!this.checkTotp(user, code)) throw new BadRequestException('Incorrect code');
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: true } });
    return { twoFactorEnabled: true };
  }

  async disableTwoFactor(userId: string, code: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.twoFactorEnabled) throw new BadRequestException('Two-factor sign-in is not on');
    if (!this.checkTotp(user, code)) throw new BadRequestException('Incorrect code');
    await this.prisma.user.update({
      where: { id: userId },
      data: { twoFactorEnabled: false, twoFactorSecret: null },
    });
    return { twoFactorEnabled: false };
  }
}

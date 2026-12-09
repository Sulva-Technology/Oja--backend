import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as speakeasy from 'speakeasy';
import * as QRCode from 'qrcode';
import { PrismaService } from '../prisma/prisma.service';
import { MailService, renderEmail } from '../mail/mail.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { decrypt, encrypt, randomToken, sha256 } from '../common/crypto';
import { LoginDto, RegisterDto } from './dto/auth.dto';
import { RequestMeta, Role } from './auth.types';

const BCRYPT_ROUNDS = 12;
// Compared against when the e-mail is unknown so login takes the same time either way.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', BCRYPT_ROUNDS);

type DbUser = Prisma.UserGetPayload<{ select: typeof userSelect }>;

const userSelect = {
  id: true,
  email: true,
  name: true,
  phone: true,
  role: true,
  password: true,
  twoFactorEnabled: true,
  twoFactorSecret: true,
  suspendedAt: true,
  deletedAt: true,
} satisfies Prisma.UserSelect;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly mail: MailService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // ─── Registration & login ────────────────────────────────────────────────

  async register(dto: RegisterDto, meta: RequestMeta) {
    const password = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    let user: DbUser;
    try {
      user = await this.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            email: dto.email,
            name: dto.name,
            phone: dto.phone,
            password,
            role: dto.role,
            ...(dto.role === 'worker' ? { workerProfile: { create: {} } } : { buyerProfile: { create: {} } }),
          },
          select: userSelect,
        });
        if (dto.referralCode) {
          // A code can be claimed once, and never by its owner.
          await tx.referral.updateMany({
            where: { code: dto.referralCode.toUpperCase(), referredUserId: null, referrerId: { not: created.id } },
            data: { referredUserId: created.id },
          });
        }
        return created;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new BadRequestException('Email already in use');
      }
      throw e;
    }
    await this.sendVerificationEmail(user.id);
    return this.issueTokens(user, meta);
  }

  async login(dto: LoginDto, meta: RequestMeta) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email }, select: userSelect });
    // Always run a bcrypt comparison so response time doesn't reveal whether the e-mail exists.
    const ok = await bcrypt.compare(dto.password, user?.password ?? DUMMY_HASH);
    if (!user || !ok) throw new UnauthorizedException('Invalid email or password');

    if (user.suspendedAt) throw new ForbiddenException('This account has been suspended. Contact support.');

    if (user.twoFactorEnabled) {
      if (!dto.code) {
        throw new UnauthorizedException({ message: 'Two-factor code required', code: '2FA_REQUIRED' });
      }
      if (!this.checkTotp(user, dto.code)) {
        throw new UnauthorizedException({ message: 'Invalid two-factor code', code: '2FA_INVALID' });
      }
    }

    // A self-deactivated account is reactivated by signing in again.
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), ...(user.deletedAt && !user.email.endsWith('@anonymized.local') ? { deletedAt: null } : {}) },
    });
    if (user.deletedAt && user.email.endsWith('@anonymized.local')) throw new UnauthorizedException('Invalid email or password');

    return this.issueTokens(user, meta);
  }

  // ─── Tokens ──────────────────────────────────────────────────────────────

  private async issueTokens(user: Pick<DbUser, 'id' | 'email' | 'name' | 'role'>, meta: RequestMeta) {
    const accessToken = await this.jwt.signAsync({ sub: user.id, role: user.role });
    const refreshToken = randomToken(48);
    await this.prisma.refreshToken.create({
      data: {
        tokenHash: sha256(refreshToken),
        userId: user.id,
        userAgent: meta.userAgent?.slice(0, 200),
        expiresAt: new Date(Date.now() + this.config.refreshTtlDays * 86_400_000),
      },
    });
    return {
      accessToken,
      access_token: accessToken,
      refreshToken,
      refresh_token: refreshToken,
      expiresIn: this.config.accessTtlSeconds,
      role: user.role,
      user: { id: user.id, email: user.email, name: user.name ?? undefined, role: user.role },
    };
  }

  /** Rotating refresh: each token works once. Replaying a used token revokes the whole family. */
  async refresh(token: string, meta: RequestMeta) {
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256(token) },
      include: { user: { select: userSelect } },
    });
    if (!record) throw new UnauthorizedException('Invalid refresh token');
    if (record.rotatedAt) {
      // This token was already exchanged for a successor, so two parties hold it: assume theft, end every session.
      this.logger.warn(`Refresh token reuse detected for user ${record.userId}; revoking all sessions`);
      await this.prisma.refreshToken.updateMany({ where: { userId: record.userId, revokedAt: null }, data: { revokedAt: new Date() } });
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (record.revokedAt) throw new UnauthorizedException('Invalid refresh token'); // logged out / password changed: just refuse
    if (record.expiresAt < new Date()) throw new UnauthorizedException('Session expired');
    if (record.user.deletedAt || record.user.suspendedAt) throw new UnauthorizedException('Account unavailable');

    const claimed = await this.prisma.refreshToken.updateMany({
      where: { id: record.id, revokedAt: null, rotatedAt: null },
      data: { revokedAt: new Date(), rotatedAt: new Date() },
    });
    if (claimed.count !== 1) throw new UnauthorizedException('Invalid refresh token'); // lost a race
    return this.issueTokens(record.user, meta);
  }

  async logout(refreshToken: string) {
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: sha256(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { message: 'Logged out successfully' };
  }

  async logoutAll(userId: string) {
    await this.prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    return { message: 'Logged out of all sessions' };
  }

  // ─── E-mail verification ─────────────────────────────────────────────────

  /** Issues a fresh single-use link (older ones stop working) and e-mails it. Never throws: mail failure must not break signup. */
  async sendVerificationEmail(userId: string): Promise<void> {
    try {
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user || user.emailVerifiedAt || user.deletedAt) return;
      const token = randomToken(32);
      await this.prisma.$transaction([
        this.prisma.emailVerification.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } }),
        this.prisma.emailVerification.create({
          data: { userId, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
        }),
      ]);
      const base = this.config.urls[user.role === 'worker' ? 'worker' : user.role === 'admin' ? 'admin' : 'buyer'];
      const url = `${base}/verify-email?token=${encodeURIComponent(token)}`;
      await this.mail.send({
        to: user.email,
        subject: 'Confirm your Oja email address',
        text: `Welcome to Oja.\n\nConfirm your email address here (valid for 24 hours): ${url}\n\nIf you didn't create an Oja account, you can ignore this email.`,
        html: renderEmail('Confirm your email', ['Welcome to Oja. Please confirm your email address so you can pay, get paid and receive important updates. This link is valid for 24 hours.', "If you didn't create an Oja account, you can safely ignore this email."], { label: 'Confirm email', url }),
      });
    } catch (e) {
      this.logger.error(`Could not send verification email: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async resendVerification(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } });
    if (user?.emailVerifiedAt) return { message: 'Your email is already verified.', verified: true };
    await this.sendVerificationEmail(userId);
    return { message: 'Verification email sent. Check your inbox.', verified: false };
  }

  async verifyEmail(token: string) {
    const record = await this.prisma.emailVerification.findUnique({ where: { tokenHash: sha256(token) } });
    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw new BadRequestException('This verification link is invalid or has expired. Request a new one.');
    }
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.emailVerification.updateMany({ where: { id: record.id, usedAt: null }, data: { usedAt: new Date() } });
      if (claimed.count !== 1) throw new BadRequestException('This verification link is invalid or has expired. Request a new one.');
      await tx.user.update({ where: { id: record.userId }, data: { emailVerifiedAt: new Date() } });
    });
    return { message: 'Email verified', verified: true };
  }

  // ─── Password management ─────────────────────────────────────────────────

  async forgotPassword(email: string) {
    const generic = { message: 'If that account exists, a reset link has been sent.' };
    if (!email.includes('@')) return generic;
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || user.deletedAt || user.suspendedAt) return generic;

    const token = randomToken(32);
    await this.prisma.$transaction([
      this.prisma.passwordReset.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } }),
      this.prisma.passwordReset.create({
        data: { userId: user.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
      }),
    ]);

    const base = this.config.urls[user.role === 'worker' ? 'worker' : user.role === 'admin' ? 'admin' : 'buyer'];
    const url = `${base}/reset-password?token=${encodeURIComponent(token)}`;
    await this.mail.send({
      to: user.email,
      subject: 'Reset your Oja password',
      text: `We received a request to reset your Oja password.\n\nReset it here (valid for 1 hour): ${url}\n\nIf you didn't ask for this, you can ignore this email.`,
      html: renderEmail('Reset your password', ['We received a request to reset your Oja password. This link is valid for 1 hour.', "If you didn't ask for this, you can safely ignore this email."], { label: 'Reset password', url }),
    });
    return generic;
  }

  async resetPassword(token: string, newPassword: string) {
    const record = await this.prisma.passwordReset.findUnique({ where: { tokenHash: sha256(token) } });
    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw new BadRequestException('Invalid or expired reset token');
    }
    const password = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.passwordReset.updateMany({ where: { id: record.id, usedAt: null }, data: { usedAt: new Date() } });
      if (claimed.count !== 1) throw new BadRequestException('Invalid or expired reset token');
      const owner = await tx.user.findUnique({ where: { id: record.userId }, select: { emailVerifiedAt: true } });
      // Following an emailed link proves the user controls the mailbox.
      await tx.user.update({ where: { id: record.userId }, data: { password, ...(owner?.emailVerifiedAt ? {} : { emailVerifiedAt: new Date() }) } });
      await tx.refreshToken.updateMany({ where: { userId: record.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });
    return { message: 'Password successfully reset' };
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string, meta: RequestMeta) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: userSelect });
    if (!(await bcrypt.compare(currentPassword, user.password))) throw new BadRequestException('Current password is incorrect');
    const password = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { password } }),
      this.prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    // Other devices are signed out; hand the current one a fresh session.
    return this.issueTokens(user, meta);
  }

  // ─── Two-factor authentication ───────────────────────────────────────────

  private checkTotp(user: Pick<DbUser, 'twoFactorSecret'>, code: string): boolean {
    if (!user.twoFactorSecret) return false;
    const secret = decrypt(user.twoFactorSecret, this.config.dataEncryptionKey);
    return speakeasy.totp.verify({ secret, encoding: 'base32', token: code, window: 1 });
  }

  async enable2fa(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, twoFactorEnabled: true } });
    if (user.twoFactorEnabled) throw new BadRequestException('2FA is already enabled');
    const secret = speakeasy.generateSecret({ length: 20, name: `Oja (${user.email})`, issuer: 'Oja' });
    await this.prisma.user.update({
      where: { id: userId },
      data: { twoFactorSecret: encrypt(secret.base32, this.config.dataEncryptionKey) },
    });
    const otpauthUrl = secret.otpauth_url as string;
    return { secret: secret.base32, otpauthUrl, qrCodeDataUrl: await QRCode.toDataURL(otpauthUrl) };
  }

  async verify2fa(userId: string, code: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: userSelect });
    if (!user.twoFactorSecret) throw new BadRequestException('2FA setup has not been started');
    if (!this.checkTotp(user, code)) throw new BadRequestException('Invalid 2FA code');
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: true } });
    return { message: '2FA successfully enabled' };
  }

  async disable2fa(userId: string, code: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: userSelect });
    if (!user.twoFactorEnabled) throw new BadRequestException('2FA is not enabled');
    if (!this.checkTotp(user, code)) throw new BadRequestException('Invalid 2FA code');
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: false, twoFactorSecret: null } });
    return { message: '2FA successfully disabled' };
  }
}

export type { Role };

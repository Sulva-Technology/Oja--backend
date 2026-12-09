import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../prisma/prisma.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { AuthUser, AdminTier, Role } from './auth.types';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.jwtSecret,
      algorithms: ['HS256'],
    });
  }

  /** Runs on every request: a suspended/deleted user is locked out immediately, not at token expiry. */
  async validate(payload: { sub: string }): Promise<AuthUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true, deletedAt: true, suspendedAt: true, adminProfile: { select: { permissionTier: true } } },
    });
    if (!user || user.deletedAt || user.suspendedAt) throw new UnauthorizedException();
    return {
      userId: user.id,
      email: user.email,
      role: user.role as Role,
      tier: user.adminProfile?.permissionTier as AdminTier | undefined,
    };
  }
}

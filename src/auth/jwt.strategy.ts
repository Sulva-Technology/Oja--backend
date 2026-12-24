import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { config } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from './guards';

export interface AccessPayload {
  sub: string;
  sid: string;
  use: 'access';
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.jwtSecret,
      algorithms: ['HS256'],
    });
  }

  /** Checks the session on every request, so signing out or suspending takes effect at once. */
  async validate(payload: AccessPayload): Promise<AuthUser> {
    if (payload.use !== 'access') throw new UnauthorizedException();
    const session = await this.prisma.session.findUnique({
      where: { id: payload.sid },
      include: { user: { include: { adminProfile: true } } },
    });
    if (!session || session.userId !== payload.sub || session.user.status !== 'active') {
      throw new UnauthorizedException();
    }
    const u = session.user;
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      sessionId: session.id,
      emailVerified: Boolean(u.emailVerifiedAt),
      tier: u.role === 'admin' ? (u.adminProfile?.tier ?? null) : null,
    };
  }
}

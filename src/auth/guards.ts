import {
  CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, Injectable, SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { AdminTier, Role } from '@prisma/client';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  sessionId: string;
  emailVerified: boolean;
  tier: AdminTier | null;
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest().user,
);

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {}

/** Attaches the user when a valid token is sent, and lets anonymous requests through. */
@Injectable()
export class OptionalAuthGuard extends AuthGuard('jwt') {
  handleRequest<T>(_err: unknown, user: T) {
    return (user || null) as T;
  }
}

export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);
/** Which admin tiers may call a route. super_admin always may. */
export const Tiers = (...tiers: AdminTier[]) => SetMetadata('tiers', tiers);
/** The route needs a confirmed email address. */
export const VerifiedEmail = () => SetMetadata('verifiedEmail', true);

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const user: AuthUser | undefined = ctx.switchToHttp().getRequest().user;
    if (!user) return false;

    const roles = this.reflector.getAllAndOverride<Role[]>('roles', targets);
    if (roles && !roles.includes(user.role)) return false;

    const tiers = this.reflector.getAllAndOverride<AdminTier[]>('tiers', targets);
    if (tiers && user.tier !== 'super_admin' && !(user.tier && tiers.includes(user.tier))) {
      throw new ForbiddenException('Your admin role does not allow this action');
    }

    if (this.reflector.getAllAndOverride<boolean>('verifiedEmail', targets) && !user.emailVerified) {
      throw new ForbiddenException('Please confirm your email address first');
    }
    return true;
  }
}

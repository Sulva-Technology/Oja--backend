import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY, TIERS_KEY } from './roles.decorator';
import { AdminTier, AuthUser, Role } from './auth.types';

/** Deny by default: a route that declares roles is closed to anyone else, including anonymous callers. */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, targets);
    const tiers = this.reflector.getAllAndOverride<AdminTier[] | undefined>(TIERS_KEY, targets);
    if (!roles && !tiers) return true;

    const user: AuthUser | undefined = context.switchToHttp().getRequest().user;
    if (!user) throw new ForbiddenException();
    if (roles && !roles.includes(user.role)) throw new ForbiddenException('Insufficient permissions');
    if (tiers) {
      if (user.role !== 'admin') throw new ForbiddenException('Insufficient permissions');
      if (user.tier !== 'super_admin' && !(user.tier && tiers.includes(user.tier))) {
        throw new ForbiddenException('Your admin permission tier cannot perform this action');
      }
    }
    return true;
  }
}

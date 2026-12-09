import { SetMetadata } from '@nestjs/common';
import { AdminTier, Role } from './auth.types';

export const ROLES_KEY = 'roles';
export const TIERS_KEY = 'adminTiers';

/** Restrict a route to these roles. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

/** Within role=admin, restrict a route to these permission tiers (super_admin always passes). */
export const AdminTiers = (...tiers: AdminTier[]) => SetMetadata(TIERS_KEY, tiers);

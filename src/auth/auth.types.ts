export type Role = 'buyer' | 'worker' | 'admin';
export type AdminTier = 'super_admin' | 'support_agent' | 'finance' | 'moderator';

/** What JwtStrategy attaches to `request.user`. */
export interface AuthUser {
  userId: string;
  email: string;
  role: Role;
  tier?: AdminTier;
}

export interface RequestMeta {
  userAgent?: string;
  ip?: string;
}

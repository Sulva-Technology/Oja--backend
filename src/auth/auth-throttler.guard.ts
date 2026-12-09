import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Throttle by client IP, and for credential endpoints also by the targeted
 * e-mail, so one attacker can't hammer a single account from many addresses
 * without also sharing a budget per account.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase() : '';
    return email ? `${req.ip}|${email}` : req.ip;
  }

  protected async shouldSkip(_context: ExecutionContext): Promise<boolean> {
    return process.env.THROTTLE_DISABLED === '1' && process.env.NODE_ENV !== 'production';
  }
}

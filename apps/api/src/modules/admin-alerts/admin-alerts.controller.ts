/**
 * admin-alerts.controller.ts
 *
 * POST /api/v1/internal/admin-alerts   Authorization: Bearer <CRON_SECRET>
 *   body: one AdminAlert (closed `kind`, ids only; unknown fields → 400)
 *   → 202 { accepted: true, outcome: 'sent' | 'disabled' | 'deduped' | 'failed' }
 *
 * Called only by the web app's server code (apps/web/src/lib/admin-alert.ts),
 * never by a browser. @Public skips the session guard; the shared CRON_SECRET
 * is the only credential. CRON_SECRET unset → 503 (a configuration fault, not
 * an open door); missing or wrong bearer → 401.
 */

import { createHash, timingSafeEqual } from 'crypto';

import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Logger,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { Public } from '../auth/decorators/public.decorator';

import { AdminAlertsService, adminAlertSchema, type AdminAlertOutcome } from './admin-alerts.service';

/** Hash first so the compare is constant-time whatever the lengths. */
function sameSecret(provided: string, secret: string): boolean {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

@Public()
@Controller('internal/admin-alerts')
export class AdminAlertsController {
  private readonly logger = new Logger(AdminAlertsController.name);

  constructor(private readonly alerts: AdminAlertsService) {}

  @Post()
  @HttpCode(202)
  async create(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
  ): Promise<{ accepted: true; outcome: AdminAlertOutcome }> {
    const secret = process.env.CRON_SECRET?.trim();
    if (!secret) {
      this.logger.error('Admin alert refused: CRON_SECRET is not set on the API.');
      throw new ServiceUnavailableException('Admin alerts are not configured');
    }
    const match = /^Bearer (.+)$/.exec(authorization ?? '');
    if (!match || !sameSecret(match[1], secret)) {
      this.logger.warn('Admin alert refused: missing or wrong bearer');
      throw new UnauthorizedException();
    }

    const parsed = adminAlertSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid admin alert' });
    }

    const outcome = await this.alerts.send(parsed.data);
    return { accepted: true, outcome };
  }
}

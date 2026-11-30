import { Module } from '@nestjs/common';

import { redisConnection } from '../jobs/bull-board.provider';
import { SocialModule } from '../social/social.module';

import { AdminAlertsController } from './admin-alerts.controller';
import { ADMIN_ALERT_DEDUPE, AdminAlertsService, RedisDedupeStore } from './admin-alerts.service';

/** Telegram alerts to the admin. The bot client comes from SocialModule (one client, one token). */
@Module({
  imports: [SocialModule],
  controllers: [AdminAlertsController],
  providers: [
    AdminAlertsService,
    // Autopilot dedupe on the same Redis BullMQ uses.
    { provide: ADMIN_ALERT_DEDUPE, useFactory: () => new RedisDedupeStore(redisConnection) },
  ],
})
export class AdminAlertsModule {}

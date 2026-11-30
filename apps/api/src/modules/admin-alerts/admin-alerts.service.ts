/**
 * admin-alerts.service.ts
 *
 * Sends Farjad one plain-text Telegram message when something happens that a
 * human must see: a bug report, a credit request, a balance that dropped below
 * 20, or an Autopilot run that stopped for a reason only he can fix.
 *
 * - The text carries ids and refs only. No emails, names, message text or
 *   customer content, so a leaked chat holds nothing personal.
 * - Plain text, no parse_mode: nothing to escape, nothing to break.
 * - ADMIN_ALERT_TELEGRAM_CHAT_ID unset → alerts are off: nothing is sent.
 * - Autopilot alerts go out once per workspace, reason and UTC day (Redis
 *   SET NX EX 26h). If Redis fails the alert is sent anyway: a duplicate is
 *   better than silence. A failed send releases the claim so the next run
 *   can try again.
 * - Never throws: an alert must never break the request that triggered it.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';

import { TelegramBotClient } from '../social/telegram/telegram-bot.client';

export const AUTOPILOT_ALERT_REASONS = [
  'LINKEDIN_RECONNECT_REQUIRED',
  'OUT_OF_CREDITS',
  'OUT_OF_CREDITS_MID_RUN',
] as const;
export type AutopilotAlertReason = (typeof AUTOPILOT_ALERT_REASONS)[number];

/** cuid / uuid / short test ids. Nothing that can carry text into the message. */
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const balance = z.number().int().min(-1_000_000_000).max(1_000_000_000);

export const adminAlertSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('bug_report'),
    ref: z.string().regex(/^CTV-[2-9A-HJKMNP-Z]{4}$/),
    userId: id,
    workspaceId: id.nullable().optional(),
  }).strict(),
  z.object({
    kind: z.literal('credit_request'),
    userId: id,
    workspaceId: id,
    balance,
  }).strict(),
  z.object({
    kind: z.literal('low_balance'),
    userId: id,
    balance,
  }).strict(),
  z.object({
    kind: z.literal('autopilot_skipped'),
    workspaceId: id,
    reason: z.enum(AUTOPILOT_ALERT_REASONS),
    userId: id.optional(),
  }).strict(),
]);
export type AdminAlert = z.infer<typeof adminAlertSchema>;

export type AdminAlertOutcome = 'sent' | 'disabled' | 'deduped' | 'failed';

// ─── Dedupe store ─────────────────────────────────────────────────────────────

export const ADMIN_ALERT_DEDUPE = Symbol('ADMIN_ALERT_DEDUPE');

export interface DedupeStore {
  /** true when this caller is the first to claim `key` inside the TTL. */
  claim(key: string, ttlSec: number): Promise<boolean>;
  release(key: string): Promise<void>;
}

type RedisLike = {
  set(key: string, value: string, ex: 'EX', ttl: number, nx: 'NX'): Promise<unknown>;
  del(key: string): Promise<unknown>;
};

/**
 * On the BullMQ ioredis connection. That connection has maxRetriesPerRequest
 * null, so with Redis down a command waits forever: every call is timed out.
 */
export class RedisDedupeStore implements DedupeStore {
  constructor(private readonly redis: RedisLike, private readonly timeoutMs = 2000) {}

  async claim(key: string, ttlSec: number): Promise<boolean> {
    const res = await this.withTimeout(this.redis.set(key, '1', 'EX', ttlSec, 'NX'));
    return res === 'OK';
  }

  async release(key: string): Promise<void> {
    await this.withTimeout(this.redis.del(key));
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Redis command timed out')), this.timeoutMs);
      p.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });
  }
}

/** For tests and local runs without Redis. */
export function memoryDedupeStore(): DedupeStore {
  const keys = new Map<string, number>();
  return {
    async claim(key, ttlSec) {
      const now = Date.now();
      const until = keys.get(key);
      if (until && until > now) return false;
      keys.set(key, now + ttlSec * 1000);
      return true;
    },
    async release(key) {
      keys.delete(key);
    },
  };
}

export const AUTOPILOT_DEDUPE_TTL_SEC = 26 * 60 * 60;

export function autopilotDedupeKey(workspaceId: string, reason: AutopilotAlertReason, now: Date): string {
  return `admin-alert:autopilot:${workspaceId}:${reason}:${now.toISOString().slice(0, 10)}`;
}

// ─── Text ─────────────────────────────────────────────────────────────────────

const REASON_TEXT: Record<AutopilotAlertReason, string> = {
  LINKEDIN_RECONNECT_REQUIRED: 'LinkedIn needs reconnecting',
  OUT_OF_CREDITS: 'out of credits',
  OUT_OF_CREDITS_MID_RUN: 'ran out of credits mid-run',
};

/** Plain text, English, ids only. `webAppUrl` without a trailing slash; no URL → no link line. */
export function formatAdminAlert(alert: AdminAlert, webAppUrl: string | undefined): string {
  const link = (path: string) => (webAppUrl ? [`${webAppUrl}${path}`] : []);
  let lines: string[];
  switch (alert.kind) {
    case 'bug_report':
      lines = [
        `New bug report ${alert.ref}`,
        `user ${alert.userId}`,
        ...(alert.workspaceId ? [`workspace ${alert.workspaceId}`] : []),
        ...link(`/en/admin/reports/${alert.ref}`),
      ];
      break;
    case 'credit_request':
      lines = [
        'Credit top-up requested',
        `user ${alert.userId}, balance ${alert.balance}`,
        `workspace ${alert.workspaceId}`,
        ...link('/en/admin?section=credits'),
      ];
      break;
    case 'low_balance':
      lines = [
        `Balance below 20: user ${alert.userId} now ${alert.balance} credits`,
        ...link(`/en/admin/users/${alert.userId}`),
      ];
      break;
    case 'autopilot_skipped':
      lines = [
        `Autopilot skipped: ${REASON_TEXT[alert.reason]} (${alert.reason})`,
        `workspace ${alert.workspaceId}`,
        ...(alert.userId ? [`user ${alert.userId}`] : []),
        ...link(`/en/admin/workspaces/${alert.workspaceId}`),
      ];
      break;
  }
  return lines.join('\n');
}

// ─── Service ──────────────────────────────────────────────────────────────────

@Injectable()
export class AdminAlertsService {
  private readonly logger = new Logger(AdminAlertsService.name);
  private loggedOff = false;

  constructor(
    private readonly telegram: TelegramBotClient,
    @Inject(ADMIN_ALERT_DEDUPE) private readonly dedupe: DedupeStore,
  ) {}

  /** Read per call: setting the variable on a running deploy needs no code change. */
  private chatId(): string | undefined {
    return process.env.ADMIN_ALERT_TELEGRAM_CHAT_ID?.trim() || undefined;
  }

  private webAppUrl(): string | undefined {
    return (process.env.WEB_APP_URL || process.env.NEXT_PUBLIC_APP_URL)?.trim().replace(/\/+$/, '') || undefined;
  }

  async send(alert: AdminAlert, now: Date = new Date()): Promise<AdminAlertOutcome> {
    try {
      const chatId = this.chatId();
      if (!chatId) {
        if (!this.loggedOff) {
          this.loggedOff = true;
          this.logger.log('Admin alerts are off: ADMIN_ALERT_TELEGRAM_CHAT_ID is not set.');
        }
        return 'disabled';
      }

      let claimed: string | null = null;
      if (alert.kind === 'autopilot_skipped') {
        const key = autopilotDedupeKey(alert.workspaceId, alert.reason, now);
        try {
          if (!(await this.dedupe.claim(key, AUTOPILOT_DEDUPE_TTL_SEC))) return 'deduped';
          claimed = key;
        } catch (e) {
          // Better a duplicate than silence.
          this.logger.error(`Admin alert dedupe failed, sending anyway: ${(e as Error).message}`);
        }
      }

      const res = await this.telegram.sendMessage({
        chat_id: chatId,
        text: formatAdminAlert(alert, this.webAppUrl()),
        link_preview_options: { is_disabled: true },
      });
      if (res.ok) return 'sent';

      // The description is already token-free (telegram-bot.client scrubs it).
      this.logger.error(`Admin alert (${alert.kind}) not sent: ${res.kind}: ${res.description}`);
      if (claimed) {
        await this.dedupe.release(claimed).catch((e: Error) =>
          this.logger.error(`Admin alert dedupe release failed: ${e.message}`),
        );
      }
      return 'failed';
    } catch (e) {
      this.logger.error(`Admin alert (${alert.kind}) failed: ${(e as Error).message}`);
      return 'failed';
    }
  }
}

/**
 * Admin alerts: the web app tells the API something happened that Farjad must
 * see (bug report, credit request, low balance, Autopilot stopped), and the
 * API sends one plain-text Telegram message to ADMIN_ALERT_TELEGRAM_CHAT_ID.
 *
 * What matters:
 *   - the endpoint is closed: no CRON_SECRET on the API → 503, missing or
 *     wrong bearer → 401, unknown fields or kinds → 400;
 *   - no chat id → nothing is sent, the request is still accepted;
 *   - Autopilot alerts go out once per workspace per reason per UTC day;
 *     a Redis failure sends anyway (a duplicate beats silence);
 *   - a Telegram failure never escapes;
 *   - the text carries ids and refs only, never an email.
 *
 * Run: pnpm --filter @contivo/api test
 */
import { strict as assert } from 'node:assert';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { HttpException } from '@nestjs/common';

import { AdminAlertsController } from '../src/modules/admin-alerts/admin-alerts.controller';
import {
  AdminAlertsService,
  RedisDedupeStore,
  autopilotDedupeKey,
  formatAdminAlert,
  memoryDedupeStore,
  type DedupeStore,
} from '../src/modules/admin-alerts/admin-alerts.service';
import { TelegramBotClient } from '../src/modules/social/telegram/telegram-bot.client';

import { fail, startFakeTelegram, type FakeTelegram } from './helpers/fake-telegram';

const TOKEN = '123456:SECRET-token_value';
const SECRET = 'cron-secret-for-tests';
const CHAT = '424242';

function statusOf(fn: () => unknown): Promise<number | null> {
  return Promise.resolve()
    .then(fn)
    .then(
      () => null,
      (e) => (e instanceof HttpException ? e.getStatus() : -1),
    );
}

describe('admin alerts', () => {
  let tg: FakeTelegram;
  const env = { ...process.env };

  before(async () => { tg = await startFakeTelegram(); });
  after(async () => { await tg.close(); });
  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    process.env.TELEGRAM_API_BASE = tg.base;
    process.env.CRON_SECRET = SECRET;
    process.env.ADMIN_ALERT_TELEGRAM_CHAT_ID = CHAT;
    process.env.WEB_APP_URL = 'https://www.example.test';
    tg.calls.length = 0;
  });
  afterEach(() => { process.env = { ...env }; });

  const make = (store: DedupeStore = memoryDedupeStore()) => {
    const service = new AdminAlertsService(new TelegramBotClient(), store);
    return { service, controller: new AdminAlertsController(service) };
  };

  const bug = { kind: 'bug_report', ref: 'CTV-7F3K', userId: 'cuser123', workspaceId: 'cws456' };

  describe('auth', () => {
    it('no CRON_SECRET on the API → 503 and nothing sent', async () => {
      delete process.env.CRON_SECRET;
      const { controller } = make();
      assert.equal(await statusOf(() => controller.create(`Bearer ${SECRET}`, bug)), 503);
      assert.equal(tg.calls.length, 0);
    });

    it('no Authorization header → 401', async () => {
      const { controller } = make();
      assert.equal(await statusOf(() => controller.create(undefined, bug)), 401);
      assert.equal(tg.calls.length, 0);
    });

    it('wrong secret → 401 (also a different length)', async () => {
      const { controller } = make();
      assert.equal(await statusOf(() => controller.create('Bearer nope', bug)), 401);
      assert.equal(await statusOf(() => controller.create(`Bearer ${SECRET}x`, bug)), 401);
      assert.equal(await statusOf(() => controller.create(SECRET, bug)), 401);
      assert.equal(tg.calls.length, 0);
    });

    it('right secret → accepted and one sendMessage', async () => {
      const { controller } = make();
      const res = await controller.create(`Bearer ${SECRET}`, bug);
      assert.equal(res.accepted, true);
      assert.equal(res.outcome, 'sent');
      assert.equal(tg.callsOf('sendMessage').length, 1);
      const sent = tg.callsOf('sendMessage')[0].body;
      assert.equal(sent.chat_id, CHAT);
      assert.equal(sent.parse_mode, undefined);
      assert.equal(
        sent.text,
        'New bug report CTV-7F3K\nuser cuser123\nworkspace cws456\nhttps://www.example.test/en/admin/reports/CTV-7F3K',
      );
    });
  });

  describe('validation', () => {
    const bad = [
      { ...bug, kind: 'something_else' },
      { ...bug, email: 'a@b.c' },
      { ...bug, ref: 'not a ref' },
      { kind: 'low_balance', userId: 'u1' },
      { kind: 'low_balance', userId: 'u1', balance: 'x' },
      { kind: 'autopilot_skipped', workspaceId: 'w1', reason: 'POLICY_DISABLED' },
      { kind: 'credit_request', userId: 'u 1; rm', workspaceId: 'w1', balance: 3 },
      null,
      'text',
    ];
    for (const body of bad) {
      it(`400 for ${JSON.stringify(body)}`, async () => {
        const { controller } = make();
        assert.equal(await statusOf(() => controller.create(`Bearer ${SECRET}`, body)), 400);
        assert.equal(tg.calls.length, 0);
      });
    }
  });

  it('no chat id → accepted, no Telegram call', async () => {
    delete process.env.ADMIN_ALERT_TELEGRAM_CHAT_ID;
    const { controller } = make();
    const res = await controller.create(`Bearer ${SECRET}`, bug);
    assert.deepEqual(res, { accepted: true, outcome: 'disabled' });
    assert.equal(tg.calls.length, 0);
  });

  describe('autopilot dedupe', () => {
    const skip = { kind: 'autopilot_skipped' as const, workspaceId: 'cws456', reason: 'OUT_OF_CREDITS' as const };
    const day = new Date('2026-11-30T23:10:00.000Z');

    it('key is per workspace, reason and UTC day', () => {
      assert.equal(autopilotDedupeKey('cws456', 'OUT_OF_CREDITS', day), 'admin-alert:autopilot:cws456:OUT_OF_CREDITS:2026-11-30');
    });

    it('second alert the same day is not sent; another reason or the next day is', async () => {
      const { service } = make();
      assert.equal(await service.send(skip, day), 'sent');
      assert.equal(await service.send(skip, new Date('2026-11-30T23:59:00.000Z')), 'deduped');
      assert.equal(await service.send({ ...skip, reason: 'LINKEDIN_RECONNECT_REQUIRED' }, day), 'sent');
      assert.equal(await service.send(skip, new Date('2026-12-01T00:01:00.000Z')), 'sent');
      assert.equal(tg.callsOf('sendMessage').length, 3);
    });

    it('claims with SET NX EX 26h', async () => {
      const calls: unknown[][] = [];
      const store = new RedisDedupeStore({
        set: async (...args: unknown[]) => { calls.push(args); return calls.length === 1 ? 'OK' : null; },
        del: async () => 1,
      });
      assert.equal(await store.claim('k', 26 * 3600), true);
      assert.equal(await store.claim('k', 26 * 3600), false);
      assert.deepEqual(calls[0], ['k', '1', 'EX', 93600, 'NX']);
    });

    it('Redis failure (error or hang) → sent anyway', async () => {
      const broken: DedupeStore = { claim: async () => { throw new Error('ECONNREFUSED'); }, release: async () => {} };
      assert.equal(await make(broken).service.send(skip, day), 'sent');
      const hanging = new RedisDedupeStore({ set: () => new Promise(() => {}), del: async () => 0 }, 50);
      assert.equal(await make(hanging).service.send(skip, day), 'sent');
      assert.equal(tg.callsOf('sendMessage').length, 2);
    });

    it('a failed send releases the claim so the next run can try again', async () => {
      const { service } = make();
      tg.queue('sendMessage', fail(500, 'Internal Server Error'));
      assert.equal(await service.send(skip, day), 'failed');
      assert.equal(await service.send(skip, day), 'sent');
    });

    it('other kinds are never deduped', async () => {
      const { service } = make();
      assert.equal(await service.send({ kind: 'low_balance', userId: 'u1', balance: 14 }, day), 'sent');
      assert.equal(await service.send({ kind: 'low_balance', userId: 'u1', balance: 14 }, day), 'sent');
    });
  });

  it('Telegram failure is swallowed: outcome failed, no throw', async () => {
    tg.queue('sendMessage', fail(400, 'Bad Request: chat not found'));
    const { controller } = make();
    const res = await controller.create(`Bearer ${SECRET}`, bug);
    assert.deepEqual(res, { accepted: true, outcome: 'failed' });
  });

  it('Telegram unreachable is swallowed', async () => {
    process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:1';
    const { service } = make();
    assert.equal(await service.send({ kind: 'low_balance', userId: 'u1', balance: 3 }), 'failed');
  });

  it('bot token unset → failed, no throw', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    const { service } = make();
    assert.equal(await service.send({ kind: 'low_balance', userId: 'u1', balance: 3 }), 'failed');
    assert.equal(tg.calls.length, 0);
  });

  describe('message text', () => {
    const base = 'https://www.example.test';
    const all = [
      formatAdminAlert({ kind: 'bug_report', ref: 'CTV-7F3K', userId: 'u1', workspaceId: null }, base),
      formatAdminAlert({ kind: 'credit_request', userId: 'u1', workspaceId: 'w1', balance: 4 }, base),
      formatAdminAlert({ kind: 'low_balance', userId: 'u1', balance: 14 }, base),
      formatAdminAlert({ kind: 'autopilot_skipped', workspaceId: 'w1', reason: 'LINKEDIN_RECONNECT_REQUIRED', userId: 'u1' }, base),
      formatAdminAlert({ kind: 'autopilot_skipped', workspaceId: 'w1', reason: 'OUT_OF_CREDITS_MID_RUN' }, undefined),
    ];

    it('never contains an @ (no emails, no handles)', () => {
      for (const text of all) assert.ok(!text.includes('@'), text);
    });

    it('links to the real admin pages', () => {
      assert.equal(all[0], 'New bug report CTV-7F3K\nuser u1\nhttps://www.example.test/en/admin/reports/CTV-7F3K');
      assert.equal(all[1], 'Credit top-up requested\nuser u1, balance 4\nworkspace w1\nhttps://www.example.test/en/admin?section=credits');
      assert.equal(all[2], 'Balance below 20: user u1 now 14 credits\nhttps://www.example.test/en/admin/users/u1');
      assert.equal(
        all[3],
        'Autopilot skipped: LinkedIn needs reconnecting (LINKEDIN_RECONNECT_REQUIRED)\nworkspace w1\nuser u1\nhttps://www.example.test/en/admin/workspaces/w1',
      );
      // No WEB_APP_URL: the alert still goes, without a link.
      assert.equal(all[4], 'Autopilot skipped: ran out of credits mid-run (OUT_OF_CREDITS_MID_RUN)\nworkspace w1');
    });
  });
});

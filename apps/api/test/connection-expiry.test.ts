/**
 * P0 30 Nov: a LinkedIn row past tokenExpiresAt must be stored EXPIRED, so
 * readers of `status` alone stop calling it connected.
 * Run: pnpm --filter @contivo/api test
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { lapsedConnectionsWhere } from '../src/modules/social/connection-expiry';
import { SocialSchedulerService } from '../src/modules/social/social-scheduler.service';

import { fakePrisma } from './helpers/fake-prisma';

const NOW = new Date('2026-11-30T12:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

function rows() {
  return [
    { id: 'li-lapsed', platform: 'LINKEDIN', status: 'CONNECTED', tokenExpiresAt: new Date('2026-11-01T00:00:00Z') },
    { id: 'li-exact', platform: 'LINKEDIN', status: 'CONNECTED', tokenExpiresAt: NOW },
    { id: 'li-valid', platform: 'LINKEDIN', status: 'CONNECTED', tokenExpiresAt: day(3) },
    { id: 'li-no-expiry', platform: 'LINKEDIN', status: 'CONNECTED', tokenExpiresAt: null },
    { id: 'li-revoked', platform: 'LINKEDIN', status: 'REVOKED', tokenExpiresAt: day(-10) },
    { id: 'x-short', platform: 'X', status: 'CONNECTED', tokenExpiresAt: day(-1) },
    { id: 'tg', platform: 'TELEGRAM', status: 'CONNECTED', tokenExpiresAt: null },
  ];
}

function scheduler(prisma: unknown) {
  return new SocialSchedulerService(prisma as never, {} as never);
}

describe('expired LinkedIn connections are stored EXPIRED', () => {
  it('moves only CONNECTED LinkedIn rows whose expiry has passed', async () => {
    const prisma = fakePrisma({ socialConnection: rows() });
    const count = await scheduler(prisma).expireLapsedConnections(NOW);
    assert.equal(count, 2);
    const status = Object.fromEntries(
      ((await prisma.socialConnection.findMany({})) as Array<{ id: string; status: string }>).map((r) => [r.id, r.status]),
    );
    assert.deepEqual(status, {
      'li-lapsed': 'EXPIRED',
      'li-exact': 'EXPIRED',
      'li-valid': 'CONNECTED',
      'li-no-expiry': 'CONNECTED',
      'li-revoked': 'REVOKED',
      'x-short': 'CONNECTED',
      tg: 'CONNECTED',
    });
  });

  it('is idempotent', async () => {
    const prisma = fakePrisma({ socialConnection: rows() });
    await scheduler(prisma).expireLapsedConnections(NOW);
    assert.equal(await scheduler(prisma).expireLapsedConnections(NOW), 0);
  });

  it('never throws when the database fails', async () => {
    const prisma = { socialConnection: { updateMany: async () => { throw new Error('db down'); } } };
    assert.equal(await scheduler(prisma).expireLapsedConnections(NOW), 0);
  });

  it('the shared where clause names LinkedIn, CONNECTED and the cutoff', () => {
    assert.deepEqual(lapsedConnectionsWhere(NOW), {
      platform: { in: ['LINKEDIN'] },
      status: 'CONNECTED',
      tokenExpiresAt: { lte: NOW },
    });
  });
});

describe('a scheduled post on an expired default connection', () => {
  it('fails as CONNECTION_EXPIRED (reconnect), not NO_CONNECTION (connect)', async () => {
    const prisma = fakePrisma({
      contentItem: [{
        id: 'ci1', workspaceId: 'w1', userId: 'u1', channel: 'linkedin', topic: 'T', content: 'Body', slug: null,
        status: 'SCHEDULED', scheduledAtUtc: new Date(Date.now() - 60_000),
      }],
      socialConnection: [
        { id: 'c-li', workspaceId: 'w1', platform: 'LINKEDIN', status: 'EXPIRED', isDefault: true, tokenExpiresAt: day(-29) },
      ],
    });
    const created: unknown[] = [];
    const svc = new SocialSchedulerService(prisma as never, { createJob: async (d: unknown) => created.push(d) } as never);
    await svc.handleScheduledPublishing();
    const [item] = (await prisma.contentItem.findMany({})) as Array<{ status: string; failedReason: string }>;
    assert.equal(item.status, 'FAILED');
    assert.match(String(item.failedReason), /^\[CONNECTION_EXPIRED\]/);
    assert.equal(created.length, 0);
  });
});

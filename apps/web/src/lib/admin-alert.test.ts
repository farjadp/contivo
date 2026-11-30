import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// notifyAdmin: the web side of the admin Telegram alerts. It POSTs one event
// to the API with the shared CRON_SECRET and never throws, never leaks the
// secret into a log, and does nothing when it is not configured.

const afterMock = vi.hoisted(() => ({ after: vi.fn() }));
vi.mock('next/server', () => afterMock);

import { alertAdmin, notifyAdmin } from './admin-alert';

const SECRET = 'cron-secret-for-tests';
const fetchMock = vi.fn();
const env = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = SECRET;
  process.env.NEXT_PUBLIC_API_URL = 'http://api.test/';
  fetchMock.mockResolvedValue(new Response('{"accepted":true}', { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
  afterMock.after.mockImplementation(() => {
    throw new Error('outside a request scope');
  });
});
afterEach(() => {
  process.env = { ...env };
  vi.unstubAllGlobals();
});

describe('notifyAdmin', () => {
  it('POSTs the event to the API with the bearer secret and a 3 s timeout', async () => {
    await notifyAdmin({ kind: 'low_balance', userId: 'u1', balance: 14 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api.test/api/v1/internal/admin-alerts');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ kind: 'low_balance', userId: 'u1', balance: 14 });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('no CRON_SECRET or no API URL: no request', async () => {
    delete process.env.CRON_SECRET;
    await notifyAdmin({ kind: 'low_balance', userId: 'u1', balance: 14 });
    process.env.CRON_SECRET = SECRET;
    delete process.env.NEXT_PUBLIC_API_URL;
    await notifyAdmin({ kind: 'low_balance', userId: 'u1', balance: 14 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a network failure or a non-2xx never throws and never logs the secret', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error(`connect ECONNREFUSED Bearer ${SECRET}`));
    await expect(notifyAdmin({ kind: 'low_balance', userId: 'u1', balance: 1 })).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 401 }));
    await expect(notifyAdmin({ kind: 'low_balance', userId: 'u1', balance: 1 })).resolves.toBeUndefined();

    expect(spy).toHaveBeenCalledTimes(2);
    for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(SECRET);
    spy.mockRestore();
  });
});

describe('alertAdmin', () => {
  it('hands the send to after() inside a request', () => {
    afterMock.after.mockImplementation(() => {});
    alertAdmin({ kind: 'low_balance', userId: 'u1', balance: 14 });
    expect(afterMock.after).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('outside a request it still sends, fire-and-forget, and returns nothing', async () => {
    expect(alertAdmin({ kind: 'low_balance', userId: 'u1', balance: 14 })).toBeUndefined();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });
});

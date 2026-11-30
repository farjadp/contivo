import { beforeEach, describe, expect, it, vi } from 'vitest';

// deductCredits alerts the admin once when a charge takes the balance from
// 20 or more to below 20, and never on the charges after that. The ledger
// write and the returned balance are unchanged.

const { prismaMock, alertMock } = vi.hoisted(() => ({
  prismaMock: { creditLedger: { aggregate: vi.fn(), create: vi.fn() } },
  alertMock: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ prisma: prismaMock }));
vi.mock('@/lib/admin-alert', () => ({ alertAdmin: alertMock, LOW_BALANCE_ALERT_THRESHOLD: 20 }));

import { deductCredits } from './credits';

function balanceIs(n: number) {
  prismaMock.creditLedger.aggregate.mockResolvedValue({ _sum: { amount: n } });
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.creditLedger.create.mockResolvedValue({});
});

describe('deductCredits: low-balance alert', () => {
  it.each([
    [25, 10, 15, true],
    [15, 5, 10, false],
    [20, 1, 19, true],
    [21, 1, 20, false],
    [100, 5, 95, false],
  ])('%i - %i = %i → alert %s', async (before, amount, after, alerts) => {
    balanceIs(before);

    const result = await deductCredits('user-1', amount, 'AUTOPILOT_DRAFT_ATTEMPT');

    expect(result).toBe(after);
    expect(prismaMock.creditLedger.create).toHaveBeenCalledWith({
      data: { userId: 'user-1', type: 'CONSUMPTION', feature: 'AUTOPILOT_DRAFT_ATTEMPT', amount: -amount, balanceAfter: after, jobId: null },
    });
    if (alerts) {
      expect(alertMock).toHaveBeenCalledTimes(1);
      expect(alertMock).toHaveBeenCalledWith({ kind: 'low_balance', userId: 'user-1', balance: after });
    } else {
      expect(alertMock).not.toHaveBeenCalled();
    }
  });

  it('no alert when the ledger write fails (and the error still propagates)', async () => {
    balanceIs(25);
    prismaMock.creditLedger.create.mockRejectedValue(new Error('db down'));

    await expect(deductCredits('user-1', 10, 'X')).rejects.toThrow('db down');
    expect(alertMock).not.toHaveBeenCalled();
  });
});

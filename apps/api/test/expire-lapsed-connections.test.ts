/**
 * The P0 30 Nov fix script: dry run by default, prints no tokens or names.
 * Run: pnpm --filter @contivo/api test
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { describeDatasource, formatRow, parseArgs } from '../scripts/expire-lapsed-connections';

describe('expire-lapsed-connections script', () => {
  it('is a dry run unless --apply is passed', () => {
    assert.deepEqual(parseArgs([]), { apply: false });
    assert.deepEqual(parseArgs(['--dry-run']), { apply: false });
    assert.deepEqual(parseArgs(['--apply']), { apply: true });
    assert.throws(() => parseArgs(['--aply']), /Unknown argument/);
  });

  it('prints the host, never the credentials', () => {
    const line = describeDatasource('postgresql://user:s3cret@db.example.com:5432/contivo?schema=public');
    assert.equal(line, 'db.example.com:5432 db=contivo schema=public');
    assert.ok(!line.includes('s3cret'));
  });

  it('a row line has ids, platform and the expiry, nothing else', () => {
    const line = formatRow(
      { id: 'c1', workspaceId: 'w1', platform: 'LINKEDIN', tokenExpiresAt: new Date('2026-11-01T00:00:00Z') },
      new Date('2026-11-30T12:00:00Z'),
    );
    assert.equal(line, '  c1  workspace=w1  LINKEDIN  expired 2026-11-01 (29 days ago)');
  });
});

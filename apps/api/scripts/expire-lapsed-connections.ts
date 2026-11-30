/**
 * expire-lapsed-connections.ts
 *
 * One-off for the P0 of 30 Nov: LinkedIn connections whose sign-in ran out
 * still stored as CONNECTED (see src/modules/social/connection-expiry.ts).
 * After the fix ships, the scheduler keeps them right every five minutes;
 * this fixes the rows that lapsed before, and shows what it would do first.
 *
 * Run from apps/api, with DATABASE_URL in the env:
 *
 *   cd apps/api
 *   pnpm exec ts-node scripts/expire-lapsed-connections.ts            # dry run (default)
 *   pnpm exec ts-node scripts/expire-lapsed-connections.ts --apply    # writes
 *
 * Against Railway, prefix with: railway run --service contivo-api
 *
 * Safety: prints the datasource host, then per row only the connection id,
 * workspace id, platform and expiry date — never tokens or account names.
 * Uses the same `where` as the scheduler, so it can only touch rows the
 * scheduler would. Idempotent: a second --apply finds nothing.
 */

import { PrismaClient } from '@prisma/client';

import { lapsedConnectionsWhere } from '../src/modules/social/connection-expiry';

export function parseArgs(args: string[]): { apply: boolean } {
  let apply = false;
  for (const a of args) {
    if (a === '--apply') apply = true;
    else if (a === '--dry-run') apply = false;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return { apply };
}

/** Host, port, database and schema only: never credentials. */
export function describeDatasource(url: string | undefined): string {
  if (!url) return '(DATABASE_URL not set)';
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ''} db=${u.pathname.replace(/^\//, '') || '?'} schema=${u.searchParams.get('schema') ?? 'public'}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

type LapsedRow = { id: string; workspaceId: string; platform: string; tokenExpiresAt: Date | null };

export function formatRow(row: LapsedRow, now: Date): string {
  const expiry = row.tokenExpiresAt ? row.tokenExpiresAt.toISOString().slice(0, 10) : '?';
  const days = row.tokenExpiresAt ? Math.floor((now.getTime() - row.tokenExpiresAt.getTime()) / 86_400_000) : '?';
  return `  ${row.id}  workspace=${row.workspaceId}  ${row.platform}  expired ${expiry} (${days} days ago)`;
}

async function main(): Promise<void> {
  const { apply } = parseArgs(process.argv.slice(2));
  console.log(`datasource: ${describeDatasource(process.env.DATABASE_URL)}`);
  console.log(apply ? 'mode: APPLY (writes)' : 'mode: dry run (no writes; pass --apply to fix)');

  const prisma = new PrismaClient();
  try {
    const now = new Date();
    const where = lapsedConnectionsWhere(now);
    const rows: LapsedRow[] = await prisma.socialConnection.findMany({
      where,
      select: { id: true, workspaceId: true, platform: true, tokenExpiresAt: true },
      orderBy: { tokenExpiresAt: 'asc' },
    });

    console.log(`stored CONNECTED but expired: ${rows.length}`);
    for (const row of rows) console.log(formatRow(row, now));

    if (!apply || rows.length === 0) return;

    const { count } = await prisma.socialConnection.updateMany({ where, data: { status: 'EXPIRED' } });
    console.log(`marked EXPIRED: ${count}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}

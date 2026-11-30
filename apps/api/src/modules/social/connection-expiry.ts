/**
 * connection-expiry.ts
 *
 * Which stored CONNECTED rows are really EXPIRED (P0, 30 Nov).
 *
 * LinkedIn (scope w_member_social) issues no refresh token: a sign-in lasts
 * 60 days, then every publish would 401. The status only moved on that 401,
 * but Autopilot skips an expired LinkedIn channel before publishing
 * (LINKEDIN_RECONNECT_REQUIRED), so the 401 never came and the row read
 * CONNECTED for weeks. Everything that reads `status` alone (admin cards,
 * the connect modal, the journey, the publish path) believed it.
 *
 * The fix moves the stored status, so every reader is right without each one
 * re-deriving it: the scheduler sweeps every few minutes, and
 * scripts/expire-lapsed-connections.ts fixes rows that lapsed before this
 * shipped. A reconnect writes CONNECTED with a new expiry (the upsert in
 * SocialConnectionsService.create), which undoes it.
 *
 * Only platforms that cannot refresh: an X or Facebook access token past its
 * expiry is normal, the publish path refreshes it first (token-refresh.service).
 * Must match NO_REFRESH_PLATFORMS in apps/web/src/lib/connection-health.ts.
 */

export const NO_REFRESH_PLATFORMS = ['LINKEDIN'] as const;

/**
 * Prisma `where` for rows that say CONNECTED but whose token ran out at or
 * before `now`. Rows without an expiry are left alone.
 */
export function lapsedConnectionsWhere(now: Date) {
  return {
    platform: { in: [...NO_REFRESH_PLATFORMS] },
    status: 'CONNECTED' as const,
    tokenExpiresAt: { lte: now },
  };
}

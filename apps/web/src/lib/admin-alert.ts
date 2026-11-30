/**
 * admin-alert.ts — tell Farjad something happened, on Telegram.
 *
 * The bot token lives only on contivo-api, so the web app does not talk to
 * Telegram: it POSTs one event to the API (/api/v1/internal/admin-alerts,
 * `Authorization: Bearer <CRON_SECRET>`), which formats and sends it. Server
 * code only; the browser never calls the API.
 *
 * Events carry ids and refs only: never an email, a name or customer text.
 *
 * An alert must never cost the user anything, so:
 *   - `notifyAdmin` never throws, times out after 3 s, and is a no-op when
 *     CRON_SECRET or NEXT_PUBLIC_API_URL is missing;
 *   - call sites use `alertAdmin`, which runs it after the response (after())
 *     inside a request and fire-and-forget outside one (cron, Autopilot).
 */

import { after } from 'next/server';

/** Autopilot skips only a human can fix. Mirrors the API's closed enum. */
export const AUTOPILOT_ALERT_REASONS = ['LINKEDIN_RECONNECT_REQUIRED', 'OUT_OF_CREDITS', 'OUT_OF_CREDITS_MID_RUN'] as const;
export type AutopilotAlertReason = (typeof AUTOPILOT_ALERT_REASONS)[number];

export function isAutopilotAlertReason(value: unknown): value is AutopilotAlertReason {
  return typeof value === 'string' && (AUTOPILOT_ALERT_REASONS as readonly string[]).includes(value);
}

export type AdminAlertEvent =
  | { kind: 'bug_report'; ref: string; userId: string; workspaceId?: string | null }
  | { kind: 'credit_request'; userId: string; workspaceId: string; balance: number }
  | { kind: 'low_balance'; userId: string; balance: number }
  | { kind: 'autopilot_skipped'; workspaceId: string; reason: AutopilotAlertReason; userId?: string };

/** The balance that, once crossed downwards, alerts the admin (lib/credits.ts deductCredits). */
export const LOW_BALANCE_ALERT_THRESHOLD = 20;

const TIMEOUT_MS = 3000;

export async function notifyAdmin(event: AdminAlertEvent): Promise<void> {
  try {
    const secret = process.env.CRON_SECRET?.trim();
    const base = process.env.NEXT_PUBLIC_API_URL?.trim().replace(/\/+$/, '');
    if (!secret || !base) return;

    const res = await fetch(`${base}/api/v1/internal/admin-alerts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!res.ok) console.error(`notifyAdmin(${event.kind}) failed: HTTP ${res.status}`);
  } catch (error) {
    // The name only: a fetch error message can echo request details.
    console.error(`notifyAdmin(${event.kind}) failed:`, error instanceof Error ? error.name : 'error');
  }
}

/** Fire-and-forget: never awaited, never throws, never delays the caller. */
export function alertAdmin(event: AdminAlertEvent): void {
  const run = () => notifyAdmin(event);
  try {
    after(run);
  } catch {
    // Outside a request scope (cron route internals, scripts): just start it.
    void run().catch(() => {});
  }
}

/**
 * autopilot/runner.ts
 *
 * Executes Autopilot policies. One run = for one workspace:
 *   1. check the policy is enabled and due
 *   2. work out how many posts are still needed for the coming week
 *   3. keep only channels that can actually publish (connected default account)
 *   4. ideate (with steering), dedupe against recent topics and the avoid list
 *   5. save ideas to the pipeline and generate drafts, each with a publish
 *      slot inside the policy window → item becomes SCHEDULED, or, when the
 *      agent's "Review drafts before they publish" is on (requireReview), is
 *      held as GENERATED with its proposed slot for the user to approve
 *   6. record an AutopilotRun with a step-by-step log
 *
 * Publishing itself happens elsewhere once an item is SCHEDULED:
 * SocialSchedulerService (Nest) for social, publishDueWebContent for blog.
 * No session — this is meant to be called from a cron-triggered route.
 */

import type { ContentChannel, Prisma } from '@prisma/client';

import { runWithAiContext, setAiContext } from '@/lib/ai-usage';
import { prisma } from '@/lib/db';
import { writeActivityLog } from '@/lib/activity-log';
import { alertAdmin, isAutopilotAlertReason } from '@/lib/admin-alert';
import {
  AI_OPERATION_COST,
  InsufficientCreditsError,
  canAfford,
  chargeCredits,
  getCreditBalance,
} from '@/lib/credits';
import {
  generateDraftForItem,
  ideateForWorkspace,
  loadIdeationContext,
  saveIdeaToPipelineCore,
} from '@/lib/content-engine';

import { CHANNEL_TO_PLATFORM, WEB_CHANNELS } from './channels';
import { AUTOPILOT_RUN_ERROR, imagesMissingError } from './run-errors';
import { evaluateDraft } from './quality-gate';
import { toStoredVerdict } from '@/lib/quality-verdict';
import { pickPublishSlots } from './schedule';
import { pickStorylineForWorkspace } from '@/lib/narrative/context';
import { asContentLanguage } from '@/lib/content-language';
import { LINKEDIN_RECONNECT_REQUIRED, isTokenExpired } from '@/lib/connection-health';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** How far ahead the runner keeps the queue filled. */
const PLANNING_HORIZON_DAYS = 7;
/** Re-run cadence when a run completes (or has nothing to do). */
const DEFAULT_RERUN_HOURS = 24;
/** Re-run sooner after a failure so a transient AI outage doesn't cost a day. */
const FAILURE_RERUN_HOURS = 3;
/** How many recent topics to consider when deduping. */
const RECENT_TOPIC_LOOKBACK = 40;
/** How many recent bodies the quality gate compares against for duplication. */
const RECENT_BODY_LOOKBACK = 10;
/** Attempts per slot: a rejected draft is regenerated this many times. */
const MAX_ATTEMPTS_PER_SLOT = 2;
/** Statuses that count as "already occupying a slot". */
const OCCUPYING_STATUSES = ['SCHEDULED', 'PUBLISHING', 'PUBLISHED'] as const;
/**
 * The status a gate-approved draft waits in when the agent requires review.
 * GENERATED is what the pipeline already shows as a finished draft awaiting
 * Approve/Schedule, and nothing publishes it: the social scheduler and the
 * web publisher both select SCHEDULED only.
 */
const HELD_FOR_REVIEW_STATUS = 'GENERATED' as const;

/**
 * Items that take a publish slot. A draft an agent is holding for review
 * keeps its proposed slot, so the next run does not fill the same week again
 * while the user has not looked yet. Only agent-made items are ever held, so
 * manual GENERATED drafts are not counted.
 */
const occupyingWhere = (agentId?: string): Prisma.ContentItemWhereInput => ({
  OR: [
    { status: { in: [...OCCUPYING_STATUSES] } },
    { status: HELD_FOR_REVIEW_STATUS, agentId: agentId ?? { not: null } },
  ],
});

/** ContentChannel → ideation `platform` hint. */
const CHANNEL_TO_IDEATION_PLATFORM: Record<string, string> = {
  linkedin: 'linkedin',
  twitter: 'x',
  instagram: 'linkedin', // no dedicated IG framework yet; short-form social is closest
  blog: 'blog',
  email: 'email',
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RunTrigger = 'cron' | 'manual';

type LogEntry = { at: string; step: string; [key: string]: unknown };

export type RunResult = {
  runId: string | null;
  policyId: string;
  workspaceId: string;
  status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'SKIPPED';
  ideasGenerated: number;
  itemsScheduled: number;
  itemsSkipped: number;
  reason?: string;
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Runs every enabled policy whose `nextRunAt` is null or in the past.
 * Processes at most `limit` policies per call so a serverless invocation
 * stays inside its time budget; call again to drain.
 */
export async function runDuePolicies(options: {
  now?: Date;
  limit?: number;
  trigger?: RunTrigger;
} = {}): Promise<RunResult[]> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(20, options.limit ?? 3));

  const due = await prisma.autopilotPolicy.findMany({
    where: {
      enabled: true,
      OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }],
    },
    orderBy: [{ nextRunAt: 'asc' }, { updatedAt: 'asc' }],
    take: limit,
    select: { id: true },
  });

  const results: RunResult[] = [];
  for (const { id } of due) {
    results.push(await runPolicy(id, { now, trigger: options.trigger ?? 'cron' }));
  }
  return results;
}

/** Runs a single policy regardless of `nextRunAt` (used by "Run now"). */
export async function runPolicy(
  policyId: string,
  options: { now?: Date; trigger?: RunTrigger } = {},
): Promise<RunResult> {
  // A cron run has no session; every model call it makes is attributed to
  // the policy's owner and workspace through this context instead.
  return runWithAiContext({}, () => runPolicyInAiContext(policyId, options));
}

async function runPolicyInAiContext(
  policyId: string,
  options: { now?: Date; trigger?: RunTrigger },
): Promise<RunResult> {
  const now = options.now ?? new Date();
  const trigger = options.trigger ?? 'manual';
  const log: LogEntry[] = [];
  const note = (step: string, extra: Record<string, unknown> = {}) =>
    log.push({ at: new Date().toISOString(), step, ...extra });

  const policy = await prisma.autopilotPolicy.findUnique({ where: { id: policyId } });
  if (!policy) {
    return skipped(policyId, '', 'policy not found');
  }
  const base = { policyId: policy.id, workspaceId: policy.workspaceId };
  const actor = { userId: policy.userId, workspaceId: policy.workspaceId };
  setAiContext(actor);

  if (!policy.enabled) {
    return skipped(policy.id, policy.workspaceId, 'policy disabled');
  }

  // Claim the run: bump nextRunAt immediately so a concurrent tick doesn't
  // double-run this policy while we're inside the AI calls.
  await prisma.autopilotPolicy.update({
    where: { id: policy.id },
    data: { lastRunAt: now, nextRunAt: addHours(now, FAILURE_RERUN_HOURS) },
  });

  const run = await prisma.autopilotRun.create({
    data: { ...base, trigger, status: 'RUNNING' },
  });

  const finish = async (
    status: RunResult['status'],
    counts: { ideasGenerated: number; itemsScheduled: number; itemsSkipped: number },
    opts: { error?: string; rerunHours?: number } = {},
  ): Promise<RunResult> => {
    await prisma.autopilotRun.update({
      where: { id: run.id },
      data: {
        status,
        ...counts,
        log: log as unknown as Prisma.InputJsonValue,
        error: opts.error ?? null,
        finishedAt: new Date(),
      },
    });
    await prisma.autopilotPolicy.update({
      where: { id: policy.id },
      data: { nextRunAt: addHours(new Date(), opts.rerunHours ?? DEFAULT_RERUN_HOURS) },
    });
    await writeActivityLog({
      userId: policy.userId,
      workspaceId: policy.workspaceId,
      action: 'AUTOPILOT_RUN',
      detail: { runId: run.id, status, trigger, ...counts, error: opts.error ?? null },
    });
    // Stopped for a reason only a human can fix: tell the admin (deduped per day by the API).
    if (status === 'SKIPPED' && isAutopilotAlertReason(opts.error)) alertAdmin({ kind: 'autopilot_skipped', workspaceId: policy.workspaceId, userId: policy.userId, reason: opts.error });
    return { runId: run.id, ...base, status, ...counts, reason: opts.error };
  };

  const zero = { ideasGenerated: 0, itemsScheduled: 0, itemsSkipped: 0 };

  try {
    // 1. Prerequisites (brand memory, matrices, keywords)
    const ctx = await loadIdeationContext(actor);
    if ('error' in ctx) {
      note('prerequisites_missing', { error: ctx.error });
      // Retry sooner than the daily cadence: the user is probably setting the
      // workspace up right now, and waiting a full day after they finish is
      // a poor experience for something meant to be hands-off.
      return finish('SKIPPED', zero, { error: ctx.error, rerunHours: FAILURE_RERUN_HOURS });
    }
    note('prerequisites_ok');

    // 1b. Can this account still pay?
    //
    // Autopilot runs unattended and makes roughly five model calls per post,
    // so before it was metered a single workspace could spend without any
    // ceiling. Running out of credits is a normal state rather than a failure:
    // the run stops, says so, and comes back on the usual cadence in case the
    // balance has been topped up by then.
    const startingBalance = await getCreditBalance(policy.userId);
    const runFloor = AI_OPERATION_COST.AUTOPILOT_IDEATION + AI_OPERATION_COST.AUTOPILOT_DRAFT_ATTEMPT;
    if (startingBalance < runFloor) {
      note('out_of_credits', { balance: startingBalance, needed: runFloor });
      // A code, not a sentence: the tab translates it (lib/autopilot/run-errors.ts).
      return finish('SKIPPED', zero, { error: AUTOPILOT_RUN_ERROR.OUT_OF_CREDITS });
    }
    note('credits', { balance: startingBalance });

    // 2. Publishable channels
    const channels = await resolvePublishableChannels(policy.workspaceId, policy.channels, note, now);
    if (channels.length === 0) {
      note('no_publishable_channels');
      // A stable code (localised in AutopilotTab) when the reason is a LinkedIn sign-in that ran out.
      const reconnect = log.some((e) => e.code === LINKEDIN_RECONNECT_REQUIRED);
      return finish('SKIPPED', zero, {
        error: reconnect
          ? LINKEDIN_RECONNECT_REQUIRED
          : 'No channel is publishable: social channels need a connected default account, and blog needs an active site connection.',
      });
    }

    // 3. How many posts are still needed for the horizon
    const horizonEnd = addDays(now, PLANNING_HORIZON_DAYS);
    const upcoming = await prisma.contentItem.findMany({
      where: {
        workspaceId: policy.workspaceId,
        agentId: policy.id,
        ...occupyingWhere(policy.id),
        scheduledAtUtc: { gte: now, lte: horizonEnd },
      },
      select: { scheduledAtUtc: true },
    });

    // Slots are still spread against everything already booked in the
    // workspace, so two agents do not schedule on top of each other.
    const workspaceBooked = await prisma.contentItem.findMany({
      where: {
        workspaceId: policy.workspaceId,
        ...occupyingWhere(),
        scheduledAtUtc: { gte: now, lte: horizonEnd },
      },
      select: { scheduledAtUtc: true },
    });
    const needed = Math.max(0, policy.postsPerWeek - upcoming.length);
    note('capacity', { postsPerWeek: policy.postsPerWeek, upcoming: upcoming.length, needed });
    if (needed === 0) {
      return finish('SKIPPED', zero, { error: 'Queue already full for the coming week.' });
    }

    // 4. Slots
    const taken = workspaceBooked.map((i) => i.scheduledAtUtc).filter((d): d is Date => Boolean(d));
    const slots = pickPublishSlots({
      now,
      count: needed,
      window: {
        timezone: policy.timezone,
        windowStartHour: policy.windowStartHour,
        windowEndHour: policy.windowEndHour,
        publishDays: policy.publishDays,
      },
      taken,
    });
    note('slots', { slots: slots.map((s) => s.toISOString()) });
    if (slots.length === 0) {
      return finish('SKIPPED', zero, { error: 'No open publish slot inside the window.' });
    }

    // 5. Ideate — ask for extra so dedupe has room, round-robin channels
    const recentTopics = await loadRecentTopics(policy.workspaceId);
    const steeringNotes = buildSteeringNotes(policy, recentTopics);
    const plan: Array<{ channel: ContentChannel; slot: Date }> = slots.map((slot, i) => ({
      channel: channels[i % channels.length],
      slot,
    }));

    let ideasGenerated = 0;
    let itemsScheduled = 0;
    let itemsSkipped = 0;
    let itemsRejected = 0;
    /** Approved by the gate but waiting for the user (requireReview). */
    let itemsHeld = 0;
    /** Drafts whose picture failed (B19): they go out text only, and the run says so. */
    let imagesMissing = 0;
    let lastImageCause: string | null = null;
    const requireReview = policy.requireReview === true;
    /** Set when the balance runs out part-way, so both loops unwind. */
    let outOfCredits = false;
    const usedTopics = [...recentTopics];
    const recentBodies = await loadRecentBodies(policy.workspaceId);

    // Group by channel so each ideation call is platform-specific.
    const byChannel = new Map<ContentChannel, Date[]>();
    for (const p of plan) byChannel.set(p.channel, [...(byChannel.get(p.channel) ?? []), p.slot]);

    // Which argument this run advances. Rotating away from recently used
    // storylines stops one claim being hammered week after week.
    const recentStorylineIds = (
      await prisma.contentItem.findMany({
        where: { workspaceId: policy.workspaceId, storylineId: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 6,
        select: { storylineId: true },
      })
    )
      .map((i) => i.storylineId)
      .filter((id): id is string => Boolean(id));

    const storyline = await pickStorylineForWorkspace(
      policy.workspaceId,
      recentStorylineIds,
      policy.storylineIds ?? [],
    );
    if (storyline) {
      note('storyline_selected', {
        storylineId: storyline.id,
        claim: storyline.claim,
        boundToAgent: (policy.storylineIds ?? []).length > 0,
      });
    } else {
      // Not an error: workspaces that predate the narrative layer keep
      // publishing exactly as before. Logged so "why is this content drifting"
      // has an answer in the run log rather than being invisible.
      note('no_storyline', {
        detail: 'Publishing without a narrative. Content will not ladder up to a claim.',
      });
    }

    for (const [channel, channelSlots] of byChannel) {
      const want = channelSlots.length;

      if (!(await canAfford(policy.userId, 'AUTOPILOT_IDEATION'))) {
        note('out_of_credits_mid_run', { channel, stage: 'ideation' });
        itemsSkipped += want;
        outOfCredits = true;
        break;
      }

      const ideation = await ideateForWorkspace(actor, {
        goal: policy.goal || undefined,
        platform: CHANNEL_TO_IDEATION_PLATFORM[channel] ?? 'linkedin',
        selectionMode: 'auto',
        requestedIdeaCount: Math.min(want * 2 + 1, 10),
        includeImages: false,
        autoInsertToCalendar: false,
        steeringNotes,
      });
      if ('error' in ideation && ideation.error) {
        note('ideation_failed', { channel, error: ideation.error });
        itemsSkipped += want;
        continue;
      }
      await chargeCredits(policy.userId, 'AUTOPILOT_IDEATION', run.id);

      const ideas: any[] = 'ideas' in ideation && Array.isArray(ideation.ideas) ? ideation.ideas : [];
      ideasGenerated += ideas.length;

      const fresh = ideas.filter((idea: any) => {
        const topic = String(idea?.topic || '').trim();
        if (!topic) return false;
        if (matchesAvoidList(topic, policy.avoidTopics)) return false;
        if (usedTopics.some((t) => topicsOverlap(t, topic))) return false;
        return true;
      });
      note('ideas', { channel, generated: ideas.length, fresh: fresh.length, want });

      let ideaCursor = 0;
      for (let i = 0; i < want; i++) {
        if (outOfCredits) break;
        const slot = channelSlots[i];
        let filled = false;

        // Each slot gets a couple of attempts: if the gate rejects a draft we
        // move to the next idea rather than publishing something unvetted.
        for (let attempt = 0; attempt < MAX_ATTEMPTS_PER_SLOT && !filled; attempt++) {
          const idea = fresh[ideaCursor++];
          if (!idea) break;

          // Checked per attempt, not once per run: a rejected draft costs the
          // same as an accepted one, so a run with a run of bad luck can empty
          // an account it started with enough in.
          if (!(await canAfford(policy.userId, 'AUTOPILOT_DRAFT_ATTEMPT'))) {
            note('out_of_credits_mid_run', { channel, stage: 'draft' });
            outOfCredits = true;
            break;
          }

          // Force the channel: an explicit channel wins over anything ideation stamped.
          const saved = await saveIdeaToPipelineCore(actor, {
            ...idea,
            agent_id: policy.id,
            channel,
            format: channel,
            auto_insert_to_calendar: false,
            framework_id: idea.framework_id ?? ('framework' in ideation ? ideation.framework?.framework_id : undefined),
            framework_name: idea.framework_name ?? ('framework' in ideation ? ideation.framework?.framework_name : undefined),
            storyline_id: storyline?.id ?? null,
          });
          if ('error' in saved && saved.error) {
            note('save_failed', { channel, topic: idea.topic, error: saved.error });
            continue;
          }
          const itemId = 'id' in saved ? saved.id : null;
          if (!itemId) continue;

          const drafted = await generateDraftForItem(actor, itemId, {
            scheduledAtUtc: slot,
            source: 'autopilot',
            manualSource: { timezone: policy.timezone },
            // Unattended posts have to clear a higher bar: strip the
            // machine-written tells, and ship artwork so the post is not a
            // wall of text in the feed.
            humanize: true,
            withImage: true,
          });
          if ('error' in drafted && drafted.error) {
            note('draft_failed', { channel, itemId, topic: idea.topic, error: drafted.error });
            continue;
          }
          const imageInfo = 'image' in drafted ? (drafted.image as { failed?: boolean; cause?: string; model?: string | null } | null) : null;
          if (imageInfo?.failed) {
            imagesMissing += 1;
            lastImageCause = imageInfo.cause ?? 'IMAGE_UNKNOWN';
            // "image: failed, text only" — the post still goes ahead.
            note('image_failed', { channel, itemId, cause: lastImageCause, model: imageInfo.model ?? null, textOnly: true });
          }

          // Charged here rather than after the gate: the draft, humanize pass
          // and image have all run by this point, so the cost is already
          // incurred whether or not the gate goes on to reject it.
          const balanceAfter = await chargeCredits(policy.userId, 'AUTOPILOT_DRAFT_ATTEMPT', run.id);
          note('charged', { channel, itemId, operation: 'AUTOPILOT_DRAFT_ATTEMPT', balanceAfter });

          // ── Quality gate: the stand-in for a human reviewer ──
          const body = 'item' in drafted ? String(drafted.item?.content || '') : '';
          const verdict = await evaluateDraft({
            content: body,
            topic: String(idea.topic || ''),
            channel,
            brandSummary: ctx.brandSummary,
            avoidTopics: policy.avoidTopics,
            recentContents: recentBodies,
            storyline,
            /*
              Without this the gate judges a Persian draft against English word
              ranges and rejects it as too short — an unattended agent that
              generates, pays for and then throws away every post it writes.
            */
            language: asContentLanguage(ctx.workspace.contentLanguage),
            aiContext: actor,
          });

          if (!verdict.approved) {
            // Pull it back out of the publish queue — a rejected draft must
            // never stay SCHEDULED, or the cron would publish it anyway.
            await prisma.contentItem.update({
              where: { id: itemId },
              data: {
                status: 'DRAFT',
                scheduledAtUtc: null,
                failedReason: `Autopilot quality gate: ${verdict.reasons[0] ?? verdict.rejectedBy}`,
                // Same field the manual paths write (B8), so every path reads one place.
                qualityVerdict: toStoredVerdict(verdict, 'autopilot'),
              },
            });
            itemsRejected += 1;
            note('gate_rejected', {
              channel,
              itemId,
              topic: idea.topic,
              rejectedBy: verdict.rejectedBy,
              scores: verdict.scores,
              judge: verdict.judge,
              judgeModel: verdict.judgeModel,
              reasons: verdict.reasons.slice(0, 3),
            });
            continue;
          }

          recentBodies.push(body);
          usedTopics.push(String(idea.topic));
          filled = true;
          const storedVerdict = toStoredVerdict(verdict, 'autopilot');

          if (requireReview) {
            // The user asked to see every draft first: take it out of the
            // publish queue, keep the slot as the proposed time.
            await prisma.contentItem.update({
              where: { id: itemId },
              data: { status: HELD_FOR_REVIEW_STATUS, qualityVerdict: storedVerdict },
            });
            itemsHeld += 1;
            note('held_for_review', {
              channel,
              itemId,
              topic: idea.topic,
              proposedSlot: slot.toISOString(),
              scores: verdict.scores,
              judge: verdict.judge,
              judgeModel: verdict.judgeModel,
            });
            continue;
          }

          // The verdict only; generateDraftForItem already made it SCHEDULED.
          await prisma.contentItem.update({
            where: { id: itemId },
            data: { qualityVerdict: storedVerdict },
          });
          itemsScheduled += 1;
          note('scheduled', {
            channel,
            itemId,
            topic: idea.topic,
            slot: slot.toISOString(),
            scores: verdict.scores,
            judge: verdict.judge,
            judgeModel: verdict.judgeModel,
            humanized: 'humanize' in drafted ? (drafted.humanize as any)?.changed ?? false : false,
            image: 'image' in drafted ? Boolean((drafted.image as any)?.imageId) : false,
          });
        }

        if (!filled) {
          itemsSkipped += 1;
          note('slot_unfilled', {
            channel,
            slot: slot.toISOString(),
            reason: outOfCredits ? 'out of credits' : 'no idea passed the quality gate',
          });
        }
      }

      if (outOfCredits) break;
    }

    const counts = { ideasGenerated, itemsScheduled, itemsSkipped };

    // An account that ran dry mid-run is not a failure to fix, so it is
    // reported as its own outcome rather than as a broken run.
    if (outOfCredits && itemsScheduled === 0 && itemsHeld === 0) {
      return finish('SKIPPED', counts, { error: AUTOPILOT_RUN_ERROR.OUT_OF_CREDITS_MID_RUN });
    }
    if (outOfCredits) {
      note('stopped_out_of_credits', { itemsScheduled });
    }
    if (itemsRejected > 0) {
      note('gate_summary', { rejected: itemsRejected });
    }
    if (itemsHeld > 0) {
      note('held_summary', { held: itemsHeld });
    }
    if (imagesMissing > 0) {
      note('image_summary', { textOnly: imagesMissing, cause: lastImageCause });
    }
    if (itemsScheduled === 0 && itemsHeld === 0) {
      return finish('FAILED', counts, {
        error: 'Nothing could be scheduled this run.',
        rerunHours: FAILURE_RERUN_HOURS,
      });
    }
    // A run whose posts lost their picture is a warning, never a plain success.
    if (imagesMissing > 0) {
      return finish('PARTIAL', counts, { error: imagesMissingError(lastImageCause ?? 'IMAGE_UNKNOWN') });
    }
    return finish(itemsSkipped > 0 ? 'PARTIAL' : 'SUCCEEDED', counts);
  } catch (err) {
    // A balance that runs out between the check and the charge is a race, not
    // a fault: report it the same way as the checked path rather than as a
    // failed run that someone has to look at.
    if (err instanceof InsufficientCreditsError) {
      note('out_of_credits_mid_run', { stage: 'charge', message: err.message });
      return finish('SKIPPED', zero, { error: AUTOPILOT_RUN_ERROR.OUT_OF_CREDITS_MID_RUN });
    }
    const message = err instanceof Error ? err.message : String(err);
    note('exception', { message });
    console.error('[autopilot] run failed', policy.id, err);
    return finish('FAILED', zero, { error: message, rerunHours: FAILURE_RERUN_HOURS });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function resolvePublishableChannels(
  workspaceId: string,
  requested: ContentChannel[],
  note: (step: string, extra?: Record<string, unknown>) => void,
  now: Date,
): Promise<ContentChannel[]> {
  const wanted = requested.length > 0 ? requested : (['linkedin'] as ContentChannel[]);
  const [connections, siteCount] = await Promise.all([
    prisma.socialConnection.findMany({
      where: { workspaceId, status: 'CONNECTED', isDefault: true },
      select: { platform: true, status: true, tokenExpiresAt: true },
    }),
    prisma.siteConnection.count({ where: { workspaceId, status: 'ACTIVE' } }),
  ]);
  // A LinkedIn sign-in past its expiry would only 401 at publish time: read-only
  // here, the API's 401 path still owns the status change.
  const expired = new Set(
    connections
      .filter((c) => isTokenExpired({ platform: String(c.platform), status: String(c.status), tokenExpiresAt: c.tokenExpiresAt }, now))
      .map((c) => String(c.platform)),
  );
  const connected = new Set(connections.map((c) => String(c.platform)));

  const ok: ContentChannel[] = [];
  for (const channel of wanted) {
    // Web channels publish through the Content API, not a social adapter.
    if (WEB_CHANNELS.includes(channel)) {
      if (siteCount === 0) {
        note('channel_skipped', { channel, reason: 'no active site connection' });
        continue;
      }
      ok.push(channel);
      continue;
    }

    const platform = CHANNEL_TO_PLATFORM[channel];
    if (!platform) {
      note('channel_skipped', { channel, reason: 'no publisher for this channel yet' });
      continue;
    }
    if (!connected.has(platform)) {
      note('channel_skipped', { channel, reason: `no connected default ${platform} account` });
      continue;
    }
    if (expired.has(platform)) {
      note('channel_skipped', { channel, code: LINKEDIN_RECONNECT_REQUIRED });
      continue;
    }
    ok.push(channel);
  }
  return ok;
}

async function loadRecentBodies(workspaceId: string): Promise<string[]> {
  const items = await prisma.contentItem.findMany({
    where: { workspaceId, status: { in: [...OCCUPYING_STATUSES] } },
    orderBy: { createdAt: 'desc' },
    take: RECENT_BODY_LOOKBACK,
    select: { content: true },
  });
  return items.map((i) => String(i.content || '')).filter(Boolean);
}

async function loadRecentTopics(workspaceId: string): Promise<string[]> {
  const items = await prisma.contentItem.findMany({
    where: { workspaceId, status: { not: 'ARCHIVED' } },
    orderBy: { createdAt: 'desc' },
    take: RECENT_TOPIC_LOOKBACK,
    select: { topic: true },
  });
  return items.map((i) => String(i.topic || '').trim()).filter(Boolean);
}

function buildSteeringNotes(
  policy: { goal: string | null; topicHints: string[]; avoidTopics: string[] },
  recentTopics: string[],
): string {
  const lines: string[] = [];
  if (policy.goal) lines.push(`- Primary goal: ${policy.goal}`);
  if (policy.topicHints.length) lines.push(`- Lean into these themes: ${policy.topicHints.join('; ')}`);
  if (policy.avoidTopics.length) lines.push(`- Never write about: ${policy.avoidTopics.join('; ')}`);
  if (recentTopics.length) {
    lines.push(
      `- Do NOT repeat or closely paraphrase these recent topics: ${recentTopics
        .slice(0, 15)
        .map((t) => `"${t}"`)
        .join(', ')}`,
    );
  }
  lines.push('- These posts will be published automatically with no human review: be accurate, specific, and safe.');
  return lines.join('\n');
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'for', 'on', 'with', 'how', 'why', 'what',
  'your', 'you', 'is', 'are', 'vs', 'from', 'that', 'this', 'it', 'at', 'by', 'as', 'be',
]);

function tokens(text: string): Set<string> {
  return new Set(
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

/** Jaccard overlap on content words; > 0.6 counts as the same topic. */
function topicsOverlap(a: string, b: string): boolean {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  const union = ta.size + tb.size - inter;
  return inter / union > 0.6;
}

function matchesAvoidList(topic: string, avoid: string[]): boolean {
  const t = topic.toLowerCase();
  return avoid.some((phrase) => {
    const p = phrase.trim().toLowerCase();
    return p.length > 0 && t.includes(p);
  });
}

function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}
function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

function skipped(policyId: string, workspaceId: string, reason: string): RunResult {
  return {
    runId: null,
    policyId,
    workspaceId,
    status: 'SKIPPED',
    ideasGenerated: 0,
    itemsScheduled: 0,
    itemsSkipped: 0,
    reason,
  };
}

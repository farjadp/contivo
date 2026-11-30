/**
 * Ordered provider chain per task (spec §Chains, Decisions 2).
 *
 * Gemini is OFF by default (CPO P0, 30 Nov). Production ai_provider_events
 * for 23–27 Nov held 27 Gemini failures (13× 503, 1× 429, the rest 60 s
 * timeouts) while OpenAI and Claude were healthy, so a Gemini-first content
 * task lost up to a minute before failing over. Every task is now
 * OpenAI → Claude. The Gemini adapter stays; AI_GEMINI_ENABLED=true brings
 * back the earlier chains (Gemini-first for content, last for the rest).
 *
 * Env overrides, no code deploy needed:
 *   AI_GEMINI_ENABLED=true             (Gemini back in the chains; default off)
 *   AI_CHAIN_<TASK>=anthropic,openai   (e.g. AI_CHAIN_COMPETITOR_JUDGE; a
 *                                       `gemini` entry is dropped while Gemini is off)
 *   AI_PROVIDER_DISABLED=anthropic     (comma list, removed from every chain)
 */

import { AI_TASKS, PROVIDER_IDS, type AiTask, type ProviderId } from './types';

const OPENAI_THEN_CLAUDE: ProviderId[] = ['openai', 'anthropic'];

/** Every task, while Gemini is off (the default). */
export const DEFAULT_CHAINS: Record<AiTask, ProviderId[]> = Object.fromEntries(
  AI_TASKS.map((task) => [task, OPENAI_THEN_CLAUDE]),
) as Record<AiTask, ProviderId[]>;

const OPENAI_FIRST: ProviderId[] = ['openai', 'anthropic', 'gemini'];
const GEMINI_FIRST: ProviderId[] = ['gemini', 'openai', 'anthropic'];

/** The chains before 30 Nov, used only when AI_GEMINI_ENABLED is set. */
export const GEMINI_ENABLED_CHAINS: Record<AiTask, ProviderId[]> = {
  competitor_web_search: OPENAI_FIRST,
  competitor_queries: OPENAI_FIRST,
  competitor_judge: OPENAI_FIRST,
  matrix_propose_axes: OPENAI_FIRST,
  matrix_score_chart: OPENAI_FIRST,
  matrix_summarise: OPENAI_FIRST,
  brand_assets: OPENAI_FIRST,
  keywords: OPENAI_FIRST,
  offerings: OPENAI_FIRST,
  website_analysis: GEMINI_FIRST,
  content_ideas: GEMINI_FIRST,
  content_draft: GEMINI_FIRST,
  instant_draft: GEMINI_FIRST,
  positioning: GEMINI_FIRST,
  serp_analysis: GEMINI_FIRST,
  legacy_competitors: GEMINI_FIRST,
  quality_gate: GEMINI_FIRST,
  humanize: GEMINI_FIRST,
  storylines: GEMINI_FIRST,
  narrative_change: GEMINI_FIRST,
  guide: GEMINI_FIRST,
  image_prompt: GEMINI_FIRST,
  report_narrative: GEMINI_FIRST,
};

type Env = Record<string, string | undefined>;

const warnedBadEntries = new Set<string>();

function parseProviderList(raw: string | undefined, source: string): ProviderId[] {
  if (!raw?.trim()) return [];
  const out: ProviderId[] = [];
  for (const entry of raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if ((PROVIDER_IDS as readonly string[]).includes(entry)) {
      if (!out.includes(entry as ProviderId)) out.push(entry as ProviderId);
    } else if (!warnedBadEntries.has(`${source}:${entry}`)) {
      warnedBadEntries.add(`${source}:${entry}`);
      console.error(`[ai] ${source} names unknown provider "${entry}" — ignored`);
    }
  }
  return out;
}

export function chainEnvName(task: AiTask): string {
  return `AI_CHAIN_${task.toUpperCase()}`;
}

/** AI_GEMINI_ENABLED=true|1|yes|on turns Gemini back on. Anything else, or unset: off. */
export function geminiEnabled(env: Env = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.AI_GEMINI_ENABLED?.trim() ?? '');
}

export function disabledProviders(env: Env = process.env): Set<ProviderId> {
  const disabled = new Set(parseProviderList(env.AI_PROVIDER_DISABLED, 'AI_PROVIDER_DISABLED'));
  if (!geminiEnabled(env)) disabled.add('gemini');
  return disabled;
}

/** The chain for `task` after env override and the kill switches. May be empty. */
export function resolveChain(task: AiTask, env: Env = process.env): ProviderId[] {
  const envName = chainEnvName(task);
  const override = parseProviderList(env[envName], envName);
  const base = override.length > 0 ? override : (geminiEnabled(env) ? GEMINI_ENABLED_CHAINS : DEFAULT_CHAINS)[task];
  const disabled = disabledProviders(env);
  return base.filter((provider) => !disabled.has(provider));
}

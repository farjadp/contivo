import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_CHAINS, GEMINI_ENABLED_CHAINS, resolveChain } from './chains';
import { forcedFailure, parseForceFail } from './force-fail';
import { createModelResolver, modelFor } from './models';
import { AI_TASKS } from './types';

describe('chains', () => {
  it('Gemini is off by default: every task is OpenAI then Claude (P0, 30 Nov)', () => {
    for (const task of AI_TASKS) {
      expect(DEFAULT_CHAINS[task]).toEqual(['openai', 'anthropic']);
      expect(resolveChain(task, {}), task).toEqual(['openai', 'anthropic']);
      expect(resolveChain(task, {}), task).not.toContain('gemini');
    }
  });

  it('only an explicit AI_GEMINI_ENABLED brings back the earlier chains', () => {
    for (const v of ['true', '1', 'YES', ' on ']) {
      expect(resolveChain('content_draft', { AI_GEMINI_ENABLED: v })).toEqual(['gemini', 'openai', 'anthropic']);
    }
    expect(resolveChain('competitor_judge', { AI_GEMINI_ENABLED: 'true' })).toEqual(['openai', 'anthropic', 'gemini']);
    for (const v of ['', 'false', '0', 'off', 'gemini']) {
      expect(resolveChain('content_draft', { AI_GEMINI_ENABLED: v })).toEqual(['openai', 'anthropic']);
    }
    for (const task of AI_TASKS) expect(GEMINI_ENABLED_CHAINS[task]).toHaveLength(3);
  });

  it('an AI_CHAIN_<TASK> that names gemini cannot sneak it back while Gemini is off', () => {
    expect(resolveChain('content_draft', { AI_CHAIN_CONTENT_DRAFT: 'gemini,anthropic' })).toEqual(['anthropic']);
    expect(resolveChain('content_draft', { AI_CHAIN_CONTENT_DRAFT: 'gemini,anthropic', AI_GEMINI_ENABLED: 'true' })).toEqual([
      'gemini',
      'anthropic',
    ]);
  });

  it('AI_CHAIN_<TASK> overrides, AI_PROVIDER_DISABLED removes', () => {
    expect(resolveChain('competitor_judge', { AI_CHAIN_COMPETITOR_JUDGE: 'anthropic, openai' })).toEqual([
      'anthropic',
      'openai',
    ]);
    expect(
      resolveChain('competitor_judge', { AI_CHAIN_COMPETITOR_JUDGE: 'anthropic,openai', AI_PROVIDER_DISABLED: 'anthropic' }),
    ).toEqual(['openai']);
    expect(resolveChain('content_draft', { AI_GEMINI_ENABLED: 'true', AI_PROVIDER_DISABLED: 'gemini' })).toEqual(['openai', 'anthropic']);
  });

  it('unknown providers in an override are ignored loudly; an all-invalid override falls back to the default', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(resolveChain('keywords', { AI_CHAIN_KEYWORDS: 'mistral' })).toEqual(DEFAULT_CHAINS.keywords);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('unknown provider "mistral"'));
    spy.mockRestore();
  });
});

describe('AI_FORCE_FAIL', () => {
  it('parses provider:class pairs', () => {
    const parsed = parseForceFail('openai:billing, gemini:rate_limit');
    expect(parsed.get('openai')).toBe('billing');
    expect(parsed.get('gemini')).toBe('rate_limit');
    expect(parsed.has('anthropic')).toBe(false);
  });

  it('rejects malformed entries', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(parseForceFail('openai:nope,foo:billing,openai').size).toBe(0);
    spy.mockRestore();
  });

  it('applies outside production', () => {
    expect(forcedFailure('openai', { NODE_ENV: 'development', AI_FORCE_FAIL: 'openai:billing' })).toBe('billing');
    expect(forcedFailure('gemini', { NODE_ENV: 'test', AI_FORCE_FAIL: 'openai:billing' })).toBeNull();
  });

  it('is completely ignored when NODE_ENV=production', () => {
    expect(forcedFailure('openai', { NODE_ENV: 'production', AI_FORCE_FAIL: 'openai:billing' })).toBeNull();
  });
});

describe('models', () => {
  const settings = {
    getGeminiModel: async () => 'gemini-admin',
    getOpenAiFallbackModel: async () => 'gpt-admin',
  };

  it('Claude: Opus 5.5 for judges/matrices/gate, Sonnet 5.5 for the rest (Decision 1)', async () => {
    const resolve = createModelResolver({}, settings);
    expect(await resolve('anthropic', 'competitor_judge')).toBe('claude-opus-5-5');
    expect(await resolve('anthropic', 'matrix_summarise')).toBe('claude-opus-5-5');
    expect(await resolve('anthropic', 'quality_gate')).toBe('claude-opus-5-5');
    expect(await resolve('anthropic', 'content_draft')).toBe('claude-sonnet-5-5');
    expect(await resolve('anthropic', 'competitor_web_search')).toBe('claude-sonnet-5-5');
  });

  it('Claude env overrides', async () => {
    const resolve = createModelResolver({ ANTHROPIC_MODEL: 'm1', ANTHROPIC_MODEL_JUDGE: 'm2' }, settings);
    expect(await resolve('anthropic', 'keywords')).toBe('m1');
    expect(await resolve('anthropic', 'competitor_judge')).toBe('m2');
  });

  it('OpenAI keeps today’s sources: search model, admin model for lib/gemini.ts tasks, default model otherwise', async () => {
    const resolve = createModelResolver({ OPENAI_SEARCH_MODEL: 'gpt-search' }, settings);
    expect(await resolve('openai', 'competitor_web_search')).toBe('gpt-search');
    expect(await resolve('openai', 'content_draft')).toBe('gpt-admin');
    expect(await resolve('openai', 'competitor_judge')).toBe('gpt-4.1');
    expect(await createModelResolver({}, settings)('openai', 'competitor_web_search')).toBe('gpt-6.2-sol');
    // C: gpt-5-mini shuts down 11 Dec; the replacement is an env change, no code
    expect(await createModelResolver({ OPENAI_SEARCH_MODEL: 'gpt-6-luna' }, settings)('openai', 'competitor_web_search')).toBe('gpt-6-luna');
  });

  it('Gemini uses the admin setting; modelOverride wins', async () => {
    const resolve = createModelResolver({}, settings);
    expect(await resolve('gemini', 'competitor_judge')).toBe('gemini-admin');
    const request = { prompt: 'x', output: { kind: 'text' as const }, timeoutMs: 1, modelOverride: { gemini: 'g-x' } };
    expect(await modelFor(resolve, 'gemini', 'content_draft', request)).toBe('g-x');
    expect(await modelFor(resolve, 'openai', 'content_draft', request)).toBe('gpt-admin');
  });
});

import { describe, expect, it } from 'vitest';

import { projectActivationConsoleRefreshNoticeV1 } from './activation-console-refresh-notice.js';

describe('activation console refresh notice', () => {
  it('starts with the view ellipsis and does not assign requiresRefresh', () => {
    const result = projectActivationConsoleRefreshNoticeV1('starting');
    expect(result).toEqual({
      status: 'refreshing',
      publicText: 'Refreshing activation snapshot\u2026',
      error: false,
    });
    expect(Object.keys(result)).toEqual(['status', 'publicText', 'error']);
    if (result.status !== 'refreshing') throw new Error('expected refreshing');
    expect(result.publicText.endsWith('\u2026')).toBe(true);
    expect(result.publicText.includes('...')).toBe(false);
    expect(result.publicText.match(/\u2026/gu)?.length).toBe(1);
  });

  it('clears the refresh latch after a refreshed phase', () => {
    const result = projectActivationConsoleRefreshNoticeV1('refreshed');
    expect(result).toEqual({
      status: 'refreshed',
      publicText: 'Activation snapshot refreshed.',
      error: false,
      requiresRefresh: false,
    });
  });

  it('keeps the view failure sentence and sets the refresh latch', () => {
    const result = projectActivationConsoleRefreshNoticeV1('failed');
    expect(result).toEqual({
      status: 'failed',
      publicText:
        'Snapshot refresh failed. Displayed states are unchanged; refresh before another request.',
      error: true,
      requiresRefresh: true,
    });
    if (result.status !== 'failed') throw new Error('expected failed');
    expect(result.publicText).not.toBe('Refresh refused.');
  });

  it.each([
    { phase: 'success' },
    { phase: 'refreshing' },
    { phase: 'starting ' },
    { phase: '' },
    { phase: null },
    { phase: undefined },
    { phase: 1 },
    { phase: { toString: () => 'failed' } },
  ])('refuses an unknown phase without public text: $phase', ({ phase }) => {
    const before = phase !== null && typeof phase === 'object' ? JSON.stringify(phase) : phase;
    const result = projectActivationConsoleRefreshNoticeV1(phase);
    expect(result).toEqual({ status: 'refused', code: 'invalid-notice' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(JSON.stringify(result)).not.toContain('publicText');
    expect(JSON.stringify(result)).not.toContain('Refresh');
    if (phase !== null && typeof phase === 'object') expect(JSON.stringify(phase)).toBe(before);
  });
});

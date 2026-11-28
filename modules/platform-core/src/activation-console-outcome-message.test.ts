import { describe, expect, it } from 'vitest';
import { projectActivationConsoleOutcomeMessageV1 } from './activation-console-outcome-message.js';

const REASON = 'synthetic-reason-do-not-drop';
const SENDING = 'Transition request in progress. Displayed states are unchanged.';
const DISPLAYED = 'Request accepted; the refreshed snapshot is displayed.';
const REFRESH_FAILED =
  'Request accepted, but snapshot refresh failed. Displayed states are unchanged; refresh before another request.';
const UNKNOWN =
  'Transition request failed; its outcome is unknown. Displayed states are unchanged. Refresh before another request.';

function project(status: unknown, refreshSucceeded: unknown, reasons: unknown) {
  return projectActivationConsoleOutcomeMessageV1(status, refreshSucceeded, reasons);
}

describe('projectActivationConsoleOutcomeMessageV1', () => {
  it('returns the in-progress message and does not append reasons', () => {
    const result = project('sending', false, [REASON]);
    expect(result).toEqual({
      status: 'sending',
      publicText: SENDING,
      error: false,
      requiresRefresh: false,
      clearSubmitted: false,
    });
    expect(JSON.stringify(result)).not.toContain(REASON);
    expect(Object.keys(result).sort()).toEqual([
      'clearSubmitted',
      'error',
      'publicText',
      'requiresRefresh',
      'status',
    ]);
  });

  it('displays the accepted refresh and keeps the reason suffix exact', () => {
    expect(project('accepted', true, [])).toEqual({
      status: 'displayed',
      publicText: DISPLAYED,
      error: false,
      requiresRefresh: false,
      clearSubmitted: true,
    });
    expect(project('accepted', true, ['one', 'two'])).toMatchObject({
      publicText: `${DISPLAYED} one two`,
    });
    expect(project('accepted', true, [''])).toMatchObject({
      publicText: `${DISPLAYED} `,
    });
    const spaced = project('accepted', true, [' keep']);
    expect(spaced).toMatchObject({ publicText: `${DISPLAYED}  keep` });
    expect(JSON.stringify(spaced)).not.toContain('activated');
  });

  it('omits reasons when the refresh after acceptance fails', () => {
    const result = project('accepted', false, [REASON, 'second']);
    expect(result).toEqual({
      status: 'refresh-failed',
      publicText: REFRESH_FAILED,
      error: true,
      requiresRefresh: true,
      clearSubmitted: false,
    });
    expect(JSON.stringify(result)).not.toContain(REASON);
  });

  it('builds refused and pending text and clears the submitted module only on refusal', () => {
    expect(project('refused', false, [])).toEqual({
      status: 'refused',
      publicText: 'Request refused. Displayed states are unchanged.',
      error: true,
      requiresRefresh: false,
      clearSubmitted: true,
    });
    expect(project('refused', true, ['alpha', 'beta'])).toMatchObject({
      status: 'refused',
      publicText: 'Request refused. alpha beta Displayed states are unchanged.',
      clearSubmitted: true,
    });
    expect(project('pending', false, [])).toEqual({
      status: 'pending',
      publicText: 'Request pending. Displayed states are unchanged.',
      error: false,
      requiresRefresh: true,
      clearSubmitted: false,
    });
    expect(project('pending', true, [REASON])).toMatchObject({
      publicText: `Request pending. ${REASON} Displayed states are unchanged.`,
      clearSubmitted: false,
      error: false,
    });
  });

  it('returns the unknown failure without reasons', () => {
    const result = project('unknown', false, [REASON]);
    expect(result).toEqual({
      status: 'unknown',
      publicText: UNKNOWN,
      error: true,
      requiresRefresh: true,
      clearSubmitted: false,
    });
    expect(JSON.stringify(result)).not.toContain(REASON);
  });

  it('returns invalid-outcome with no public text for a bad status, flag, or reason', () => {
    const cases: Array<[unknown, unknown, unknown]> = [
      ['displayed', true, []],
      ['refresh-failed', false, []],
      ['invalid', false, []],
      ['Accepted', true, []],
      ['', false, []],
      [null, false, []],
      ['accepted', 1, []],
      ['accepted', 'true', []],
      ['accepted', null, []],
      ['sending', undefined, []],
      ['refused', false, [REASON, 1]],
      ['unknown', false, [null]],
      ['pending', false, REASON],
      ['accepted', true, { length: 1, 0: REASON }],
    ];
    for (const [status, refreshSucceeded, reasons] of cases) {
      const result = project(status, refreshSucceeded, reasons);
      expect(result).toEqual({ status: 'invalid', code: 'invalid-outcome' });
      expect(Object.keys(result).sort()).toEqual(['code', 'status']);
      expect(JSON.stringify(result)).not.toContain(REASON);
      expect(JSON.stringify(result)).not.toContain('publicText');
    }
  });

  it('does not mutate the reason list', () => {
    const reasons = ['alpha'];
    const result = project('accepted', true, reasons);
    reasons[0] = 'beta';
    reasons.push('gamma');
    expect(result).toMatchObject({ publicText: `${DISPLAYED} alpha` });
    expect(reasons).toEqual(['beta', 'gamma']);
  });

  it('returns invalid-outcome when a read throws and does not copy the error text', () => {
    const reasons = new Proxy([REASON], {
      get() {
        throw new Error(REASON);
      },
    });
    const result = project('accepted', true, reasons);
    expect(result).toEqual({ status: 'invalid', code: 'invalid-outcome' });
    expect(JSON.stringify(result)).not.toContain(REASON);
  });
});

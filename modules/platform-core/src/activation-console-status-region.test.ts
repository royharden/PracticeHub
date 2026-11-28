import { describe, expect, it } from 'vitest';
import { projectActivationConsoleStatusRegionV1 } from './activation-console-status-region.js';

const INITIAL = 'Choose a module transition to request.';
const HELP =
  'Enter existing IDs, separated by commas or new lines. IDs do not establish approval or authority; the server validates every request.';
const LEAK = 'synthetic-status-do-not-replace';

function project(kind: unknown, error: unknown, text: unknown) {
  return projectActivationConsoleStatusRegionV1(kind, error, text);
}

describe('projectActivationConsoleStatusRegionV1', () => {
  it('returns the initial polite status and does not copy supplied text', () => {
    for (const error of [false, true]) {
      const result = project('initial', error, LEAK);
      expect(result).toEqual({ status: 'region', publicText: INITIAL, alert: false });
      expect(JSON.stringify(result)).not.toContain(LEAK);
      expect(Object.keys(result).sort()).toEqual(['alert', 'publicText', 'status']);
    }
  });

  it('returns the help sentence and says ids are not authority', () => {
    const result = project('help', true, LEAK);
    expect(result).toEqual({ status: 'region', publicText: HELP, alert: false });
    expect(HELP).toContain('do not establish approval or authority');
    expect(JSON.stringify(result)).not.toContain(LEAK);
  });

  it('does not read supplied text for the initial region', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(project('initial', false, proxy)).toEqual({
      status: 'region',
      publicText: INITIAL,
      alert: false,
    });
  });

  it('returns supplied status text unchanged and adds an alert only when error is true', () => {
    const text = '  Request refused. Displayed states are unchanged.  ';
    expect(project('status', false, text)).toEqual({
      status: 'region',
      publicText: text,
      alert: false,
    });
    const alerted = project('status', true, text);
    expect(alerted).toEqual({ status: 'region', publicText: text, alert: true });
    expect(project('status', false, '')).toEqual({
      status: 'region',
      publicText: '',
      alert: false,
    });
    expect(JSON.stringify(alerted)).not.toContain('role');
  });

  it('refuses another kind, a non-boolean error, or a non-string status text', () => {
    const bait = { leak: LEAK };
    const before = Object.keys(bait);
    const cases: Array<[unknown, unknown, unknown]> = [
      ['alert', false, LEAK],
      ['region', true, LEAK],
      ['Initial', false, INITIAL],
      ['', false, LEAK],
      [null, false, LEAK],
      ['initial', 1, INITIAL],
      ['help', 'true', HELP],
      ['status', null, LEAK],
      ['status', undefined, LEAK],
      ['status', true, 42],
      ['status', false, null],
      ['status', true, bait],
    ];
    for (const [kind, error, text] of cases) {
      const result = project(kind, error, text);
      expect(result).toEqual({ status: 'refused', code: 'invalid-region' });
      expect(Object.keys(result).sort()).toEqual(['code', 'status']);
      expect(JSON.stringify(result)).not.toContain(LEAK);
      expect(JSON.stringify(result)).not.toContain('publicText');
    }
    expect(Object.keys(bait)).toEqual(before);
  });

  it('refuses when the status text cannot be read and does not copy the error', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const result = project('status', true, proxy);
    expect(result).toEqual({ status: 'refused', code: 'invalid-region' });
    expect(JSON.stringify(result)).not.toContain('revoked');
    expect(JSON.stringify(result)).not.toContain(LEAK);
  });
});

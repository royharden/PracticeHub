import { describe, expect, it } from 'vitest';
import { projectActivationConsoleBusyGuardV1 } from './activation-console-busy-guard.js';

const ACTIONS = ['refresh', 'submit', 'change', 'input'] as const;
const LEAK = 'synthetic-guard-do-not-echo';

function guard(action: unknown, busy: unknown, destroyed: unknown) {
  return projectActivationConsoleBusyGuardV1(action, busy, destroyed);
}

describe('projectActivationConsoleBusyGuardV1', () => {
  it('ignores every action when busy or destroyed and reports both flags', () => {
    const cases: Array<[boolean, boolean]> = [
      [true, false],
      [false, true],
      [true, true],
    ];
    for (const action of ACTIONS) {
      for (const [busy, destroyed] of cases) {
        const result = guard(action, busy, destroyed);
        expect(result).toEqual({ status: 'ignored', busy, destroyed });
        expect(Object.keys(result).sort()).toEqual(['busy', 'destroyed', 'status']);
        expect(JSON.stringify(result)).not.toContain('publicText');
        expect(JSON.stringify(result)).not.toContain('permitted');
      }
    }
  });

  it('returns open when both flags are false and does not grant a send', () => {
    for (const action of ACTIONS) {
      const result = guard(action, false, false);
      expect(result).toEqual({ status: 'open', busy: false, destroyed: false });
      expect(Object.keys(result).sort()).toEqual(['busy', 'destroyed', 'status']);
      expect(JSON.stringify(result)).not.toContain('permitted');
    }
  });

  it('refuses a non-boolean flag or an action outside the four names', () => {
    const cases: Array<[unknown, unknown, unknown]> = [
      ['refresh', 1, false],
      ['refresh', 'true', false],
      ['submit', true, null],
      ['change', undefined, false],
      ['input', false, 'false'],
      ['click', true, true],
      ['Refresh', false, false],
      ['', true, false],
      [null, false, false],
      ['refresh', true, LEAK],
    ];
    for (const [action, busy, destroyed] of cases) {
      const result = guard(action, busy, destroyed);
      expect(result).toEqual({ status: 'refused', code: 'invalid-guard' });
      expect(Object.keys(result).sort()).toEqual(['code', 'status']);
      expect(JSON.stringify(result)).not.toContain(LEAK);
      expect(JSON.stringify(result)).not.toContain('publicText');
    }
  });

  it('refuses when a read throws and does not copy the error text', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const result = guard('refresh', proxy, false);
    expect(result).toEqual({ status: 'refused', code: 'invalid-guard' });
    expect(JSON.stringify(result)).not.toContain('revoked');
    expect(JSON.stringify(result)).not.toContain(LEAK);
  });
});

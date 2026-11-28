import { describe, expect, it } from 'vitest';

import {
  activationConsoleRefreshClearanceCeilingV1,
  projectActivationConsoleRefreshClearanceV1,
  type ActivationConsoleDraftDispositionV1,
  type ActivationConsoleDraftMapV1,
  type ActivationConsoleRetainedDraftV1,
  type ActivationConsoleTaggedRefreshV1,
} from './activation-console-refresh-clearance.js';

const hostile = 'HOSTILE_REASON_<img src=x onerror="globalThis.injected=true">';

function draft(
  disposition: ActivationConsoleDraftDispositionV1,
  evidence: string,
  approvals = `${disposition}-approval`,
  target = 'simulated',
): ActivationConsoleRetainedDraftV1 {
  return { target, evidence, approvals, disposition };
}

function map(
  drafts: Readonly<Record<string, ActivationConsoleRetainedDraftV1>>,
  replayGuard: boolean,
): ActivationConsoleDraftMapV1 {
  return { drafts, replayGuard };
}

const retained = map(
  {
    'module-a': draft('unsent', 'module-a-unsent-evidence', 'module-a-unsent-approval', 'reviewed'),
    'module-b': draft('accepted', 'module-b-submitted-evidence', 'module-b-submitted-approval'),
    'module-c': draft(
      'refused',
      'module-c-refused-evidence',
      'module-c-refused-approval',
      'reviewed',
    ),
  },
  true,
);

describe('activation console refresh clearance', () => {
  it('states that a synthetic refresh is not an authoritative server response and calls no port', () => {
    expect(activationConsoleRefreshClearanceCeilingV1).toEqual({
      syntheticRefreshIsAuthoritativeServerResponse: false,
      callsAPort: false,
    });
    expect(projectActivationConsoleRefreshClearanceV1.length).toBe(2);
  });

  it.each(['another-module-action', 'retarget', 'refusal', 'same-tenant'] as const)(
    '%s leaves unsent drafts in place and does not copy a hostile reason',
    (tag) => {
      const refresh: ActivationConsoleTaggedRefreshV1 = { tag, reason: hostile };
      const result = projectActivationConsoleRefreshClearanceV1(retained, refresh);
      expect(result).toBe(retained);
      expect(result.drafts['module-a']).toEqual({
        target: 'reviewed',
        evidence: 'module-a-unsent-evidence',
        approvals: 'module-a-unsent-approval',
        disposition: 'unsent',
      });
      expect(result.replayGuard).toBe(true);
      expect(JSON.stringify(result)).not.toContain('HOSTILE_REASON_');
      expect(refresh.reason).toBe(hostile);
    },
  );

  it.each(['accepted', 'pending', 'unknown'] as const)(
    'succeeded refresh removes a present %s draft and keeps a present unsent draft',
    (disposition) => {
      const previous = map(
        {
          'module-a': draft(disposition, 'a-submitted-evidence', 'a-submitted-approval'),
          'module-b': draft('unsent', 'b-unsent-evidence', 'b-unsent-approval', 'reviewed'),
        },
        true,
      );
      const before = structuredClone(previous);
      const moduleIds = ['module-a', 'module-b', 'module-new'];
      const refresh: ActivationConsoleTaggedRefreshV1 = {
        tag: 'succeeded',
        snapshot: { moduleIds },
        reason: hostile,
        synthetic: true,
      };
      const result = projectActivationConsoleRefreshClearanceV1(previous, refresh);
      expect(previous).toEqual(before);
      expect(moduleIds).toEqual(['module-a', 'module-b', 'module-new']);
      expect(result.drafts['module-a']).toBeUndefined();
      expect(result.drafts['module-new']).toBeUndefined();
      expect(result.drafts['module-b']).toEqual(previous.drafts['module-b']);
      expect(result.drafts['module-b']).not.toBe(previous.drafts['module-b']);
      expect(result.replayGuard).toBe(false);
      expect(previous.replayGuard).toBe(true);
      expect(Object.keys(result)).toEqual(['drafts', 'replayGuard']);
      expect(JSON.stringify(result)).not.toContain('HOSTILE_REASON_');
      expect(JSON.stringify(result)).not.toContain('authoritative');
    },
  );

  it('keeps a refused draft when the succeeded snapshot still contains that module', () => {
    const previous = map(
      {
        'module-a': draft('refused', 'module-a-evidence', 'module-a-approval'),
        'module-b': draft('unsent', 'b-unsent-evidence', 'b-unsent-approval'),
      },
      false,
    );
    const result = projectActivationConsoleRefreshClearanceV1(previous, {
      tag: 'succeeded',
      snapshot: { moduleIds: ['module-a', 'module-b'] },
      reason: hostile,
      synthetic: true,
    });
    expect(result.drafts['module-a']).toEqual(previous.drafts['module-a']);
    expect(result.drafts['module-b']).toEqual(previous.drafts['module-b']);
    expect(Object.keys(result.drafts)).toEqual(['module-a', 'module-b']);
    expect(result.replayGuard).toBe(false);
  });

  it.each(['failed', 'mismatched'] as const)(
    '%s returns the previous map unchanged, including the replay guard',
    (tag) => {
      const refresh: ActivationConsoleTaggedRefreshV1 = { tag, reason: hostile };
      const result = projectActivationConsoleRefreshClearanceV1(retained, refresh);
      expect(result).toBe(retained);
      expect(result.replayGuard).toBe(true);
      expect(result.drafts['module-b']?.evidence).toBe('module-b-submitted-evidence');
      expect(JSON.stringify(result)).not.toContain('HOSTILE_REASON_');
    },
  );

  it('drops modules absent from a succeeded snapshot and keeps present unsent drafts', () => {
    const previous = map(
      {
        'module-a': draft('unsent', 'kept-evidence', 'kept-approval', 'reviewed'),
        'module-gone': draft('unsent', 'gone-evidence', 'gone-approval'),
        'module-submitted-gone': draft(
          'accepted',
          'submitted-gone-evidence',
          'submitted-gone-approval',
        ),
        'module-refused-gone': draft('refused', 'refused-gone-evidence', 'refused-gone-approval'),
      },
      true,
    );
    const before = structuredClone(previous);
    const result = projectActivationConsoleRefreshClearanceV1(previous, {
      tag: 'succeeded',
      snapshot: { moduleIds: ['module-a'] },
      synthetic: false,
    });
    const withoutSynthetic = projectActivationConsoleRefreshClearanceV1(previous, {
      tag: 'succeeded',
      snapshot: { moduleIds: ['module-a'] },
      synthetic: true,
      reason: hostile,
    });
    expect(previous).toEqual(before);
    expect(Object.keys(result.drafts)).toEqual(['module-a']);
    expect(result.drafts['module-a']).toEqual({
      target: 'reviewed',
      evidence: 'kept-evidence',
      approvals: 'kept-approval',
      disposition: 'unsent',
    });
    expect(result).toEqual(withoutSynthetic);
    expect(JSON.stringify(result)).not.toContain('HOSTILE_REASON_');
    expect(JSON.stringify(result)).not.toContain('gone-evidence');
  });

  it('keeps an own __proto__ unsent draft and an own __proto__ refused draft', () => {
    for (const disposition of ['unsent', 'refused'] as const) {
      const kept = draft(
        disposition,
        `${disposition}-proto-evidence`,
        `${disposition}-proto-approval`,
        'reviewed',
      );
      const other = draft('unsent', 'b-unsent-evidence', 'b-unsent-approval');
      const drafts: Record<string, ActivationConsoleRetainedDraftV1> = {};
      Object.defineProperty(drafts, '__proto__', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: kept,
      });
      Object.defineProperty(drafts, 'module-b', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: other,
      });
      const previous = map(drafts, true);
      const result = projectActivationConsoleRefreshClearanceV1(previous, {
        tag: 'succeeded',
        snapshot: { moduleIds: ['__proto__', 'module-b'] },
        reason: hostile,
        synthetic: true,
      });
      const stored = Object.getOwnPropertyDescriptor(result.drafts, '__proto__');
      expect(stored?.enumerable).toBe(true);
      expect(stored?.value).toEqual(kept);
      expect(stored?.value).not.toBe(kept);
      expect(Object.getPrototypeOf(result.drafts)).toBe(Object.prototype);
      expect(Object.keys(result.drafts)).toEqual(['__proto__', 'module-b']);
      expect(JSON.stringify(result.drafts)).toContain(`${disposition}-proto-evidence`);
      expect(Object.getOwnPropertyDescriptor(drafts, '__proto__')?.value).toBe(kept);
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  projectActivationConsoleFormControlsV1 as project,
  type ActivationConsoleFormControlsInputV1,
  type ActivationConsoleFormTransitionV1,
} from './activation-console-form-controls.js';

function row(
  targetState: string,
  permitted: boolean,
  requiredEvidence: readonly string[] = [],
  requiredApprovals: readonly string[] = [],
  reasons: readonly string[] = [],
): ActivationConsoleFormTransitionV1 {
  return {
    targetState,
    permitted,
    requiredEvidence,
    requiredApprovals,
    reasons,
  } as ActivationConsoleFormTransitionV1;
}

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

describe('activation form controls', () => {
  it('keeps option order, requires only the selected lists, and leaves an enabled submit undispatched', () => {
    const input = {
      draftTarget: 'scaffolded',
      requiresRefresh: false,
      busy: false,
      transitions: [
        row('active', false, ['evidence-hidden'], [], ['do-not-leak']),
        row('scaffolded', true, ['synthetic:receipt'], ['synthetic-approval'], ['also-hidden']),
        row('simulated', true),
      ],
    };
    const before = structuredClone(input);
    const result = project(input);
    expect(input).toEqual(before);
    expect(result).toEqual({
      status: 'projected',
      selectDisabled: false,
      options: [
        { targetState: 'active', disabled: true },
        { targetState: 'scaffolded', disabled: false },
        { targetState: 'simulated', disabled: false },
      ],
      evidenceRequired: true,
      approvalsRequired: true,
      submitDisabled: false,
      fieldsetDisabled: false,
    });
    expect(JSON.stringify(result)).not.toContain('do-not-leak');
    expect(JSON.stringify(result)).not.toContain('also-hidden');
    expect(JSON.stringify(result)).not.toContain('synthetic:receipt');
    expect(result).not.toHaveProperty('accepted');
    expect(result).not.toHaveProperty('dispatched');
    const frozen = structuredClone(input);
    freeze(frozen);
    expect(project(frozen)).toEqual(result);
    const selected = input.transitions[1];
    if (selected === undefined) throw new Error('expected the selected transition');
    (selected as { targetState: string }).targetState = 'mutated';
    expect(result).toEqual(
      project({ ...input, transitions: before.transitions, draftTarget: 'scaffolded' }),
    );
  });

  it('disables the select and returns no options when the list is empty or none are permitted', () => {
    expect(
      project({ draftTarget: '', requiresRefresh: false, busy: false, transitions: [] }),
    ).toEqual({
      status: 'projected',
      selectDisabled: true,
      options: [],
      evidenceRequired: false,
      approvalsRequired: false,
      submitDisabled: true,
      fieldsetDisabled: false,
    });
    const none = project({
      draftTarget: 'active',
      requiresRefresh: false,
      busy: false,
      transitions: [row('active', false, ['needed'])],
    });
    expect(none).toEqual({
      status: 'projected',
      selectDisabled: true,
      options: [{ targetState: 'active', disabled: true }],
      evidenceRequired: true,
      approvalsRequired: false,
      submitDisabled: true,
      fieldsetDisabled: false,
    });
  });

  it('requires neither list for an unmatched target and lets refresh and busy disable different controls', () => {
    const transitions = [row('scaffolded', true, ['needed'], ['approval'])];
    expect(
      project({ draftTarget: 'missing', requiresRefresh: false, busy: false, transitions }),
    ).toEqual({
      status: 'projected',
      selectDisabled: false,
      options: [{ targetState: 'scaffolded', disabled: false }],
      evidenceRequired: false,
      approvalsRequired: false,
      submitDisabled: true,
      fieldsetDisabled: false,
    });
    const refresh = project({
      draftTarget: 'scaffolded',
      requiresRefresh: true,
      busy: false,
      transitions,
    });
    expect(refresh.status).toBe('projected');
    if (refresh.status !== 'projected') throw new Error('expected projected');
    expect(refresh.submitDisabled).toBe(true);
    expect(refresh.fieldsetDisabled).toBe(false);
    const busy = project({
      draftTarget: 'scaffolded',
      requiresRefresh: false,
      busy: true,
      transitions,
    });
    if (busy.status !== 'projected') throw new Error('expected projected');
    expect(busy.submitDisabled).toBe(false);
    expect(busy.fieldsetDisabled).toBe(true);
  });

  it('refuses a non-boolean control or a requirements value that is not an array', () => {
    const base = {
      draftTarget: 'scaffolded',
      requiresRefresh: false,
      busy: false,
      transitions: [row('scaffolded', true)],
    };
    for (const bad of [
      { ...base, requiresRefresh: 'true', reasons: ['do-not-leak'] },
      { ...base, busy: 1, reasons: ['do-not-leak'] },
      {
        ...base,
        transitions: [{ targetState: 'scaffolded', permitted: 'yes', reasons: ['do-not-leak'] }],
      },
      {
        ...base,
        transitions: [{ targetState: 'scaffolded', permitted: true, requiredEvidence: 'needed' }],
      },
      {
        ...base,
        transitions: [{ targetState: 'scaffolded', permitted: true, requiredApprovals: 'needed' }],
      },
      null,
    ]) {
      const result = project(bad as unknown as ActivationConsoleFormControlsInputV1);
      expect(result).toEqual({ status: 'refused', code: 'invalid-controls' });
      expect(result).not.toHaveProperty('options');
      expect(JSON.stringify(result)).not.toContain('do-not-leak');
    }
  });

  it('does not read an inherited permitted flag as a projected option', () => {
    const entry: Record<string, unknown> = Object.create({
      permitted: true,
      reasons: ['inherited-reason'],
    });
    entry['targetState'] = 'active';
    const result = project({
      draftTarget: 'active',
      requiresRefresh: false,
      busy: false,
      transitions: [entry],
    } as unknown as ActivationConsoleFormControlsInputV1);
    expect(result).toEqual({ status: 'refused', code: 'invalid-controls' });
    expect(JSON.stringify(result)).not.toContain('inherited-reason');
    expect(JSON.stringify(result)).not.toContain('active');
  });
});

import { describe, expect, it } from 'vitest';
import {
  seedActivationConsoleControlV1 as seed,
  submitActivationConsoleControlV1 as submit,
  type ActivationConsoleControlSubmitV1,
  type ActivationConsoleControlTransitionV1,
} from './activation-console-control-gate.js';

const refreshText = 'Refresh the activation snapshot before another request.';
const unavailableText = 'This transition is unavailable. Refresh the snapshot for current choices.';

function row(
  targetState: string,
  permitted: boolean,
  reasons: readonly string[] = [],
): ActivationConsoleControlTransitionV1 {
  return { targetState, permitted, reasons } as ActivationConsoleControlTransitionV1 & {
    reasons: readonly string[];
  };
}

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

describe('activation control gate', () => {
  it('seeds the first permitted target and leaves evidence and approvals empty', () => {
    const transitions = [
      row('active', false, ['do-not-leak']),
      row('scaffolded', true, ['also-hidden']),
      row('simulated', true),
    ];
    const before = structuredClone(transitions);
    const result = seed(transitions);
    expect(transitions).toEqual(before);
    expect(result).toEqual({ target: 'scaffolded', evidence: '', approvals: '' });
    expect(JSON.stringify(result)).not.toContain('do-not-leak');
    expect(JSON.stringify(result)).not.toContain('also-hidden');
    const frozen = structuredClone(transitions);
    freeze(frozen);
    expect(seed(frozen)).toEqual(result);
    expect(seed([row('pilot', false), row('shadow', false)])).toEqual({
      target: '',
      evidence: '',
      approvals: '',
    });
  });

  it('does not treat an inherited permitted flag as the seed', () => {
    const entry: Record<string, unknown> = Object.create({
      permitted: true,
      reasons: ['inherited-reason'],
    });
    entry['targetState'] = 'active';
    const result = seed([entry] as unknown as readonly ActivationConsoleControlTransitionV1[]);
    expect(result.target).toBe('');
    expect(JSON.stringify(result)).not.toContain('inherited-reason');
  });

  it('blocks a permitted target while refresh is required and does not copy reasons', () => {
    const input = {
      requiresRefresh: true,
      selectedTarget: 'scaffolded',
      transitions: [row('scaffolded', true, ['do-not-leak'])],
    };
    const before = structuredClone(input);
    const result = submit(input);
    expect(input).toEqual(before);
    expect(result).toEqual({
      status: 'blocked',
      code: 'refresh-required',
      publicText: refreshText,
    });
    expect(JSON.stringify(result)).not.toContain('do-not-leak');
    expect(result).not.toHaveProperty('targetState');
  });

  it('blocks a missing, blank, or unpermitted target when refresh is not required', () => {
    const transitions = [row('scaffolded', false, ['preview-reason'])];
    expect(submit({ requiresRefresh: false, selectedTarget: '', transitions })).toEqual({
      status: 'blocked',
      code: 'unavailable',
      publicText: unavailableText,
    });
    expect(submit({ requiresRefresh: false, selectedTarget: '   ', transitions })).toEqual({
      status: 'blocked',
      code: 'unavailable',
      publicText: unavailableText,
    });
    expect(submit({ requiresRefresh: false, selectedTarget: 'missing', transitions })).toEqual({
      status: 'blocked',
      code: 'unavailable',
      publicText: unavailableText,
    });
    const refused = submit({ requiresRefresh: false, selectedTarget: 'scaffolded', transitions });
    expect(refused).toEqual({
      status: 'blocked',
      code: 'unavailable',
      publicText: unavailableText,
    });
    expect(JSON.stringify(refused)).not.toContain('preview-reason');
    const omitted = {
      requiresRefresh: false,
      transitions,
    } as unknown as ActivationConsoleControlSubmitV1;
    expect(submit(omitted)).toEqual({
      status: 'blocked',
      code: 'unavailable',
      publicText: unavailableText,
    });
  });

  it('returns selectable for a permitted target and does not dispatch or check evidence', () => {
    const input = {
      requiresRefresh: false,
      selectedTarget: 'scaffolded',
      transitions: [row('disabled', false), row('scaffolded', true, ['do-not-leak'])],
    };
    const result = submit(input);
    expect(result).toEqual({ status: 'selectable', targetState: 'scaffolded' });
    expect(Object.keys(result).sort()).toEqual(['status', 'targetState']);
    expect(result).not.toHaveProperty('accepted');
    expect(result).not.toHaveProperty('executed');
    expect(result).not.toHaveProperty('publicText');
    expect(JSON.stringify(result)).not.toContain('do-not-leak');
    const selected = input.transitions[1];
    if (selected === undefined) throw new Error('expected the permitted transition');
    (selected as { targetState: string }).targetState = 'mutated';
    expect(result).toEqual({ status: 'selectable', targetState: 'scaffolded' });
  });

  it('uses one invalid-control code for a non-boolean refresh flag or permitted flag', () => {
    const transitions = [row('scaffolded', true)];
    const badRefresh = submit({
      requiresRefresh: 'true',
      selectedTarget: 'scaffolded',
      transitions,
      reasons: ['do-not-leak'],
    } as unknown as ActivationConsoleControlSubmitV1);
    expect(badRefresh).toEqual({ status: 'blocked', code: 'invalid-control' });
    expect(badRefresh).not.toHaveProperty('publicText');
    expect(JSON.stringify(badRefresh)).not.toContain('do-not-leak');
    const badPermitted = submit({
      requiresRefresh: false,
      selectedTarget: 'scaffolded',
      transitions: [{ targetState: 'scaffolded', permitted: 'yes', reasons: ['do-not-leak'] }],
    } as unknown as ActivationConsoleControlSubmitV1);
    expect(badPermitted).toEqual({ status: 'blocked', code: 'invalid-control' });
    expect(JSON.stringify(badPermitted)).not.toContain('do-not-leak');
    expect(submit(null as unknown as ActivationConsoleControlSubmitV1)).toEqual({
      status: 'blocked',
      code: 'invalid-control',
    });
  });
});

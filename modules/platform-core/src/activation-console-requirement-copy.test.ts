import { describe, expect, it } from 'vitest';
import {
  projectActivationConsoleRequirementCopyV1 as project,
  type ActivationConsoleRequirementCopyInputV1,
  type ActivationConsoleRequirementTransitionV1,
} from './activation-console-requirement-copy.js';

function transition(
  permitted: boolean,
  reasons: readonly string[] = [],
  requiredApprovals: readonly string[] = [],
  requiredEvidence: readonly string[] = [],
): ActivationConsoleRequirementTransitionV1 {
  return { permitted, reasons, requiredApprovals, requiredEvidence };
}

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

function expectRefused(input: unknown): void {
  const result = project(input as ActivationConsoleRequirementCopyInputV1);
  expect(result).toEqual({ status: 'refused', code: 'invalid-copy' });
  expect(result).not.toHaveProperty('publicText');
  expect(JSON.stringify(result)).not.toContain('do-not-leak');
  expect(JSON.stringify(result)).not.toContain('<');
}

describe('activation requirement copy', () => {
  it('returns the view availability sentences and empty labels without dispatch or markup', () => {
    const result = project({
      moduleCount: 4,
      transitions: [transition(true), transition(false)],
    });
    expect(result).toEqual({
      status: 'projected',
      transitions: [
        {
          availability: 'Request available; the server must validate it.',
          reasons: 'No additional reasons supplied.',
          approvals: 'None listed.',
          evidence: 'None listed.',
        },
        {
          availability: 'Request unavailable.',
          reasons: 'No additional reasons supplied.',
          approvals: 'None listed.',
          evidence: 'None listed.',
        },
      ],
    });
    expect(result).not.toHaveProperty('accepted');
    expect(result).not.toHaveProperty('dispatched');
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain('<p>');
    expect(encoded).not.toContain('&amp;');
    expect(encoded).not.toContain('No modules in this snapshot.');
  });

  it('returns a count for a non-empty list and does not copy the item strings', () => {
    const result = project({
      moduleCount: 2,
      transitions: [
        transition(
          true,
          ['do-not-leak-reason', '<script>'],
          ['do-not-leak-approval'],
          ['', 'do-not-leak-evidence', 'synthetic:receipt'],
        ),
      ],
    });
    expect(result).toEqual({
      status: 'projected',
      transitions: [
        {
          availability: 'Request available; the server must validate it.',
          reasons: { status: 'items', count: 2 },
          approvals: { status: 'items', count: 1 },
          evidence: { status: 'items', count: 3 },
        },
      ],
    });
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain('do-not-leak');
    expect(encoded).not.toContain('<script>');
    expect(encoded).not.toContain('synthetic:receipt');
    expect(encoded).not.toContain('No additional reasons supplied.');
    expect(encoded).not.toContain('None listed.');
  });

  it('uses the snapshot empty sentence only for module count 0 and the transition sentence for an empty list', () => {
    expect(project({ moduleCount: 1, transitions: [] })).toEqual({
      status: 'none',
      publicText: 'No transitions available.',
    });
    expect(project({ moduleCount: 0.5, transitions: [] })).toEqual({
      status: 'none',
      publicText: 'No transitions available.',
    });
    expect(project({ moduleCount: 3, transitions: [transition(false)] })).toEqual({
      status: 'projected',
      transitions: [
        {
          availability: 'Request unavailable.',
          reasons: 'No additional reasons supplied.',
          approvals: 'None listed.',
          evidence: 'None listed.',
        },
      ],
    });
    const hidden = project({
      moduleCount: 0,
      transitions: [transition(true, ['do-not-leak-hidden'])],
    });
    expect(hidden).toEqual({ status: 'empty', publicText: 'No modules in this snapshot.' });
    expect(JSON.stringify(hidden)).not.toContain('do-not-leak-hidden');
    expect(JSON.stringify(hidden)).not.toContain('Request available');
    expect(project({ moduleCount: 0, transitions: [] })).toEqual({
      status: 'empty',
      publicText: 'No modules in this snapshot.',
    });
  });

  it('refuses a non-boolean permitted flag, a list that is not an array of strings, or a negative module count', () => {
    expectRefused({ moduleCount: 1, transitions: [transition(true), { permitted: 'yes' }] });
    expectRefused({ moduleCount: -1, transitions: [] });
    expectRefused({ moduleCount: -0.5, transitions: [transition(true)] });
    expectRefused({ moduleCount: Number.NaN, transitions: [] });
    expectRefused({ moduleCount: Number.POSITIVE_INFINITY, transitions: [] });
    expectRefused(null);
    expectRefused({ moduleCount: 1, transitions: 'do-not-leak' });
    const mixed = transition(true, ['ok']);
    (mixed.reasons as unknown[])[1] = 2;
    expectRefused({ moduleCount: 1, transitions: [mixed] });
    const hole: string[] = ['ok'];
    hole.length = 2;
    expectRefused({ moduleCount: 1, transitions: [transition(true, hole)] });
    expectRefused({
      moduleCount: 1,
      transitions: [
        { permitted: true, reasons: 'do-not-leak', requiredApprovals: [], requiredEvidence: [] },
      ],
    });
    expectRefused({
      moduleCount: 1,
      transitions: [
        { permitted: false, reasons: [], requiredApprovals: null, requiredEvidence: [] },
      ],
    });
    expectRefused({
      moduleCount: 1,
      transitions: [
        { permitted: false, reasons: [], requiredApprovals: [], requiredEvidence: { length: 1 } },
      ],
    });
    const inherited = Object.create({
      permitted: true,
      reasons: ['do-not-leak-inherited'],
      requiredApprovals: [],
      requiredEvidence: [],
    }) as ActivationConsoleRequirementTransitionV1;
    expectRefused({ moduleCount: 1, transitions: [inherited] });
    const sparse: ActivationConsoleRequirementTransitionV1[] = [transition(true)];
    sparse.length = 2;
    expectRefused({ moduleCount: 1, transitions: sparse });
    expectRefused({ moduleCount: 0, transitions: [{ permitted: 'do-not-leak' }] });
    const throwing: Record<string, unknown> = { transitions: [] };
    Object.defineProperty(throwing, 'moduleCount', {
      get() {
        throw new Error('do-not-leak');
      },
    });
    expectRefused(throwing);
  });

  it('does not mutate inputs, and later edits do not change the earlier copy', () => {
    const reasons = ['do-not-leak-reason'];
    const approvals = ['do-not-leak-approval'];
    const evidence = ['do-not-leak-evidence'];
    const input = {
      moduleCount: 2,
      transitions: [transition(true, reasons, approvals, evidence)],
    };
    const before = structuredClone(input);
    const result = project(input);
    const frozen = structuredClone(input);
    freeze(frozen);
    expect(project(frozen)).toEqual(result);
    expect(input).toEqual(before);
    reasons[0] = 'changed-reason';
    approvals.push('later-approval');
    expect(result).toEqual({
      status: 'projected',
      transitions: [
        {
          availability: 'Request available; the server must validate it.',
          reasons: { status: 'items', count: 1 },
          approvals: { status: 'items', count: 1 },
          evidence: { status: 'items', count: 1 },
        },
      ],
    });
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain('do-not-leak');
    expect(encoded).not.toContain('changed-reason');
    expect(encoded).not.toContain('later-approval');
  });
});

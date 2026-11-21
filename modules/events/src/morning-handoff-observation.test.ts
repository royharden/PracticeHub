import { describe, expect, it, vi } from 'vitest';

import { observeMorningHandoff } from './morning-handoff-observation.js';
import * as coverage from './coverage.js';

function validInput() {
  return {
    handoffId: 'synthetic-handoff',
    fromOwnerRef: 'synthetic-departing' as string | null,
    toOwnerRef: 'synthetic-owner',
    generatedAt: '2026-01-02T12:00:00Z',
    overnightItems: [
      {
        workItemId: 'synthetic-item',
        risk: 'urgent',
        contextPackageRef: 'synthetic-context',
      },
    ],
  };
}

describe('morning handoff observation', () => {
  it('observes one overnight item and copies its id, risk, and context reference', () => {
    const input = validInput();
    const before = structuredClone(input);
    const result = observeMorningHandoff(input);
    expect(result).toEqual({
      status: 'observed',
      handoff: {
        handoffId: 'synthetic-handoff',
        kind: 'morning-handoff',
        fromOwnerRef: 'synthetic-departing',
        toOwnerRef: 'synthetic-owner',
        generatedAt: '2026-01-02T12:00:00Z',
        itemCount: 1,
        manifest: [
          {
            workItemId: 'synthetic-item',
            risk: 'urgent',
            contextPackageRef: 'synthetic-context',
          },
        ],
      },
    });
    if (result.status !== 'observed') throw new Error('expected an observed handoff');
    expect(Object.keys(result.handoff)).toEqual([
      'handoffId',
      'kind',
      'fromOwnerRef',
      'toOwnerRef',
      'generatedAt',
      'itemCount',
      'manifest',
    ]);
    expect(Object.keys(result.handoff.manifest[0] ?? {})).toEqual([
      'workItemId',
      'risk',
      'contextPackageRef',
    ]);
    expect(input).toEqual(before);
  });

  it('observes an empty overnight list when fromOwnerRef is null', () => {
    const input = validInput();
    input.fromOwnerRef = null;
    input.overnightItems = [];
    const before = structuredClone(input);
    const spy = vi.spyOn(coverage, 'buildMorningHandoff');
    const result = observeMorningHandoff(input);
    expect(result).toEqual({
      status: 'observed',
      handoff: {
        handoffId: 'synthetic-handoff',
        kind: 'morning-handoff',
        fromOwnerRef: null,
        toOwnerRef: 'synthetic-owner',
        generatedAt: '2026-01-02T12:00:00Z',
        itemCount: 0,
        manifest: [],
      },
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(input).toEqual(before);
    spy.mockRestore();
  });

  it('refuses a repeated workItemId from OnCallError with no artifact and no exception text', () => {
    const input = validInput();
    const first = input.overnightItems[0];
    if (first === undefined) throw new Error('expected an overnight item');
    input.overnightItems = [first, { ...first }];
    const before = structuredClone(input);
    const spy = vi.spyOn(coverage, 'buildMorningHandoff');
    const result = observeMorningHandoff(input);
    const body = JSON.stringify(result);
    expect(result).toEqual({ status: 'refused', code: 'invalid-handoff' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(body).not.toContain('twice');
    expect(body).not.toContain('OnCallError');
    expect(body).not.toContain('morning handoff lists');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(input).toEqual(before);
    spy.mockRestore();
  });

  it.each([
    {
      name: 'handoffId outside the grammar',
      apply: (input: ReturnType<typeof validInput>) => {
        input.handoffId = 'Synthetic-Handoff';
      },
    },
    {
      name: 'toOwnerRef outside the grammar',
      apply: (input: ReturnType<typeof validInput>) => {
        input.toOwnerRef = 'Synthetic-Owner';
      },
    },
    {
      name: 'non-null fromOwnerRef outside the grammar',
      apply: (input: ReturnType<typeof validInput>) => {
        input.fromOwnerRef = 'departing owner';
      },
    },
    {
      name: 'unknown risk',
      apply: (input: ReturnType<typeof validInput>) => {
        const first = input.overnightItems[0];
        if (first === undefined) throw new Error('expected an overnight item');
        first.risk = 'high';
      },
    },
    {
      name: 'generatedAt that is not an ISO UTC instant',
      apply: (input: ReturnType<typeof validInput>) => {
        input.generatedAt = '2026-01-02T12:00:00-04:00';
      },
    },
  ])('refuses a $name before the helper call', ({ apply }) => {
    const input = validInput();
    apply(input);
    const before = structuredClone(input);
    const spy = vi.spyOn(coverage, 'buildMorningHandoff');
    const result = observeMorningHandoff(input);
    expect(result).toEqual({ status: 'refused', code: 'invalid-handoff' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(spy).not.toHaveBeenCalled();
    expect(input).toEqual(before);
    spy.mockRestore();
  });
});

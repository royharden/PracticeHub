import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  observeInitialWorkItem,
  type InitialWorkItemOpenRequestV1,
} from './initial-work-item-observation.js';
import * as workitem from './workitem.js';

const LEAK = 'synthetic-open-leak';

function open(
  overrides: Partial<InitialWorkItemOpenRequestV1> = {},
): InitialWorkItemOpenRequestV1 {
  return {
    workItemId: 'synthetic-item',
    origin: 'admin',
    purpose: 'synthetic',
    risk: 'routine',
    serviceTier: 'synthetic',
    slaPolicyId: 'synthetic-policy',
    policyVersion: 1,
    responseDueAt: null,
    poolId: 'synthetic-pool',
    openedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function typedOpen(
  subjectRef?: string,
  slaPolicyId: string | null = 'synthetic-policy',
  policyVersion: number | null = 1,
): workitem.WorkItemOpen {
  const base = {
    workItemId: 'synthetic-item',
    origin: 'admin' as const,
    purpose: 'synthetic',
    risk: 'routine' as const,
    serviceTier: 'synthetic',
    slaPolicyId,
    policyVersion,
    responseDueAt: null,
    poolId: 'synthetic-pool',
    openedAt: '2026-01-01T00:00:00Z',
  };
  return subjectRef === undefined ? base : { ...base, subjectRef };
}

describe('observeInitialWorkItem', () => {
  it('calls the real open helper and does not copy its defaults or fold a log', () => {
    const source = readFileSync(
      new URL('./initial-work-item-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('initialWorkItem');
    expect(source).not.toContain('foldWorkItem');
    expect(source).not.toContain('applyWorkItemEvent');
    expect(source).not.toContain('isClaimable');
    expect(source).not.toContain('unmatched');
    expect(source).not.toContain('normal');
    expect(source).not.toContain('ownerRef');
    expect(source).not.toContain('watchers');
    expect(source).not.toContain('escalated');
    expect(source).not.toContain('firstOwnedAt');
    expect(source).not.toContain('lastEventSeq');
    expect(source).not.toContain('hasSla');
  });

  it('observes the named open descriptor from the real helper', () => {
    const result = observeInitialWorkItem(open());
    expect(result).toEqual({ status: 'observed', item: workitem.initialWorkItem(typedOpen()) });
    if (result.status !== 'observed') {
      return;
    }
    expect(result.item.hasSla).toBe(true);
    expect(result.item.status).toBe('unmatched');
    expect(result.item.priority).toBe('normal');
    expect(result.item.ownerRef).toBeNull();
    expect(result.item.watchers).toEqual([]);
    expect(result.item.escalated).toBe(false);
    expect(result.item.firstOwnedAt).toBeNull();
    expect(result.item.lastEventSeq).toBe(0);
    expect(result.item.poolId).toBe('synthetic-pool');
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.keys(result).sort()).toEqual(['item', 'status']);
    expect(Object.hasOwn(result, 'events')).toBe(false);
  });

  it('returns a null subject when omitted and the supplied subject when present', () => {
    const omitted = observeInitialWorkItem(open());
    const supplied = observeInitialWorkItem(open({ subjectRef: 'synthetic-subject' }));
    expect(omitted).toEqual({ status: 'observed', item: workitem.initialWorkItem(typedOpen()) });
    expect(supplied).toEqual({
      status: 'observed',
      item: workitem.initialWorkItem(typedOpen('synthetic-subject')),
    });
    if (omitted.status === 'observed') {
      expect(omitted.item.subjectRef).toBeNull();
    }
    if (supplied.status === 'observed') {
      expect(supplied.item.subjectRef).toBe('synthetic-subject');
    }
  });

  it('reports hasSla only when both policy fields are present', () => {
    const bothNull = observeInitialWorkItem(open({ slaPolicyId: null, policyVersion: null }));
    const policyOnly = observeInitialWorkItem(open({ policyVersion: null }));
    const versionOnly = observeInitialWorkItem(open({ slaPolicyId: null }));
    expect(bothNull).toEqual({
      status: 'observed',
      item: workitem.initialWorkItem(typedOpen(undefined, null, null)),
    });
    expect(policyOnly).toEqual({
      status: 'observed',
      item: workitem.initialWorkItem(typedOpen(undefined, 'synthetic-policy', null)),
    });
    expect(versionOnly).toEqual({
      status: 'observed',
      item: workitem.initialWorkItem(typedOpen(undefined, null, 1)),
    });
    for (const result of [bothNull, policyOnly, versionOnly]) {
      if (result.status === 'observed') {
        expect(result.item.hasSla).toBe(false);
      }
    }
  });

  it('refuses an unknown origin or risk without calling the open helper', () => {
    const initial = vi.spyOn(workitem, 'initialWorkItem');
    const fold = vi.spyOn(workitem, 'foldWorkItem');
    const apply = vi.spyOn(workitem, 'applyWorkItemEvent');
    const claimable = vi.spyOn(workitem, 'isClaimable');
    const cases: InitialWorkItemOpenRequestV1[] = [
      open({ origin: 'email' }),
      open({ origin: 'Admin' }),
      open({ origin: null }),
      open({ risk: 'low' }),
      open({ risk: 'ROUTINE' }),
      open({ origin: 'thread', risk: 'mystery' }),
    ];
    try {
      for (const input of cases) {
        initial.mockClear();
        const result = observeInitialWorkItem(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-open' });
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(initial).not.toHaveBeenCalled();
        expect(JSON.stringify(result)).not.toContain('email');
        expect(JSON.stringify(result)).not.toContain('mystery');
        expect(JSON.stringify(result)).not.toContain(LEAK);
      }
      expect(fold).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(claimable).not.toHaveBeenCalled();
    } finally {
      initial.mockRestore();
      fold.mockRestore();
      apply.mockRestore();
      claimable.mockRestore();
    }
  });

  it('returns the real helper object once and does not fold', () => {
    const initial = vi.spyOn(workitem, 'initialWorkItem');
    const fold = vi.spyOn(workitem, 'foldWorkItem');
    const apply = vi.spyOn(workitem, 'applyWorkItemEvent');
    const claimable = vi.spyOn(workitem, 'isClaimable');
    try {
      const result = observeInitialWorkItem(open());
      expect(initial).toHaveBeenCalledTimes(1);
      expect(fold).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(claimable).not.toHaveBeenCalled();
      expect(result.status).toBe('observed');
      if (result.status === 'observed') {
        expect(result.item).toBe(initial.mock.results[0]?.value);
      }
    } finally {
      initial.mockRestore();
      fold.mockRestore();
      apply.mockRestore();
      claimable.mockRestore();
    }
  });

  it('does not mutate the open descriptor', () => {
    const input = {
      workItemId: 'synthetic-item',
      origin: 'admin',
      purpose: 'synthetic',
      risk: 'routine',
      serviceTier: 'synthetic',
      slaPolicyId: 'synthetic-policy',
      policyVersion: 1,
      responseDueAt: null,
      poolId: 'synthetic-pool',
      openedAt: '2026-01-01T00:00:00Z',
    };
    const before = JSON.stringify(input);
    const result = observeInitialWorkItem(input);
    input.poolId = 'changed-pool';
    expect(result).toEqual({ status: 'observed', item: workitem.initialWorkItem(typedOpen()) });
    expect(input.poolId).toBe('changed-pool');
    expect(JSON.parse(before).poolId).toBe('synthetic-pool');
  });

  it('refuses when a read throws and does not call the open helper or copy the error', () => {
    const initial = vi.spyOn(workitem, 'initialWorkItem');
    const input = new Proxy(open(), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeInitialWorkItem(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-open' });
      expect(initial).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      initial.mockRestore();
    }
  });
});

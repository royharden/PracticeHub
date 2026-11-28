import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeClaimable } from './claimable-observation.js';
import { isClaimable, type WorkItem, type WorkItemStatus } from './workitem.js';

const privateText = 'private-claimable-error-text';

function item(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    workItemId: 'synthetic-item',
    origin: 'admin',
    subjectRef: null,
    purpose: 'synthetic',
    risk: 'routine',
    serviceTier: 'synthetic',
    slaPolicyId: null,
    policyVersion: null,
    hasSla: false,
    status: 'open',
    priority: 'normal',
    ownerRef: null,
    poolId: 'synthetic-pool',
    watchers: [],
    escalated: false,
    openedAt: '2026-01-01T00:00:00Z',
    responseDueAt: null,
    firstOwnedAt: null,
    lastEventSeq: 0,
    ...overrides,
  };
}

describe('claimable observation', () => {
  it('calls the real precondition and does not fold or claim', () => {
    const source = readFileSync(new URL('./claimable-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('isClaimable');
    expect(source).not.toContain('applyWorkItemEvent');
    expect(source).not.toContain('foldWorkItem');
    expect(source).not.toContain('initialWorkItem');
    expect(source).not.toContain("!== 'resolved'");
    expect(source).not.toContain('ownerRef === null');
  });

  it.each(['unmatched', 'open', 'pending', 'snoozed', 'reopened'] as const)(
    'observes an unowned %s item as claimable',
    (status: WorkItemStatus) => {
      const sample = item({ status, ownerRef: null });
      const watchers = sample.watchers;
      const before = JSON.stringify(sample);
      const result = observeClaimable(sample);
      expect(result).toEqual({ status: 'observed', claimable: true });
      expect(result).toEqual({ status: 'observed', claimable: isClaimable(sample) });
      expect(Object.isFrozen(result)).toBe(true);
      expect(JSON.stringify(sample)).toBe(before);
      expect(sample.watchers).toBe(watchers);
    },
  );

  it('observes an owned open item and a resolved unowned item as not claimable', () => {
    const owned = item({ status: 'open', ownerRef: 'synthetic-owner' });
    const resolved = item({ status: 'resolved', ownerRef: null });
    expect(observeClaimable(owned)).toEqual({
      status: 'observed',
      claimable: isClaimable(owned),
    });
    expect(observeClaimable(resolved)).toEqual({
      status: 'observed',
      claimable: false,
    });
    expect(Object.hasOwn(observeClaimable(owned), 'code')).toBe(false);
  });

  it('refuses an unknown status before the helper reads it again', () => {
    let reads = 0;
    const sample = item();
    Object.defineProperty(sample, 'status', {
      configurable: true,
      get() {
        reads += 1;
        if (reads > 1) throw new Error(privateText);
        return 'not-a-status';
      },
    });
    const result = observeClaimable(sample);
    expect(result).toEqual({ status: 'refused', code: 'invalid-claimable' });
    expect(reads).toBe(1);
    expect(Object.hasOwn(result, 'claimable')).toBe(false);
    expect(JSON.stringify(result)).not.toContain(privateText);
  });

  it.each([4, undefined, { ref: 'synthetic-owner' }])(
    'refuses ownerRef %s without a second helper read',
    (ownerRef) => {
      let reads = 0;
      const sample = item();
      Object.defineProperty(sample, 'ownerRef', {
        configurable: true,
        get() {
          reads += 1;
          if (reads > 1) throw new Error(privateText);
          return ownerRef;
        },
      });
      const result = observeClaimable(sample as WorkItem);
      expect(result).toEqual({ status: 'refused', code: 'invalid-claimable' });
      expect(reads).toBe(1);
      expect(JSON.stringify(result)).not.toContain(privateText);
    },
  );
});

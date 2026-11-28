import { describe, expect, it, vi } from 'vitest';

import { observeWorklistPriority } from './worklist-priority-observation.js';
import type { WorkItem } from './workitem.js';
import * as worklist from './worklist.js';
import type { WorklistEntry, WorklistSlaState } from './worklist.js';

function item(
  workItemId: string,
  hasSla: boolean,
  openedAt: string,
  responseDueAt: string | null,
): WorkItem {
  return {
    workItemId,
    origin: 'admin',
    subjectRef: null,
    purpose: 'synthetic',
    risk: 'routine',
    serviceTier: 'synthetic',
    slaPolicyId: hasSla ? 'synthetic-policy' : null,
    policyVersion: hasSla ? 1 : null,
    hasSla,
    status: 'unmatched',
    priority: 'normal',
    ownerRef: null,
    poolId: 'synthetic-pool',
    watchers: [],
    escalated: false,
    openedAt,
    responseDueAt,
    firstOwnedAt: null,
    lastEventSeq: 0,
  };
}

function entry(
  workItemId: string,
  slaState: WorklistSlaState,
  hasSla: boolean,
  openedAt: string,
  responseDueAt: string | null,
  timeToBreachSeconds: number | null,
): WorklistEntry {
  return {
    item: item(workItemId, hasSla, openedAt, responseDueAt),
    governingTimer: null,
    slaState,
    timeToBreachSeconds,
  };
}

function ids(entries: readonly { readonly item: { readonly workItemId: string } }[]): string[] {
  return entries.map((row) => row.item.workItemId);
}

describe('worklist priority observation', () => {
  it('observes an empty list', () => {
    const spy = vi.spyOn(worklist, 'prioritizeWorklist');
    const result = observeWorklistPriority([]);
    expect(result).toEqual({ status: 'observed', entries: [] });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('orders breached, then approaching SLA work, then work with no SLA', () => {
    const rows = [
      entry('none-item', 'none', false, '2026-01-01T00:00:00Z', null, null),
      entry('approaching-item', 'approaching', true, '2026-01-01T00:00:00Z', null, 30),
      entry('breached-item', 'breached', true, '2026-01-01T00:00:00Z', null, -1),
    ];
    const before = structuredClone(rows);
    const result = observeWorklistPriority(rows);
    expect(result).toEqual({ status: 'observed', entries: [rows[2], rows[1], rows[0]] });
    expect(rows).toEqual(before);
  });

  it('places an escalated entry with no SLA before an approaching entry', () => {
    const rows = [
      entry('approaching-item', 'approaching', true, '2026-01-01T00:00:00Z', null, 10),
      entry(
        'escalated-item',
        'escalated',
        false,
        '2026-01-02T00:00:00Z',
        '2026-01-01T00:00:00Z',
        null,
      ),
    ];
    const before = structuredClone(rows);
    const result = observeWorklistPriority(rows);
    expect(result).toEqual({ status: 'observed', entries: [rows[1], rows[0]] });
    if (result.status !== 'observed') throw new Error('expected observed entries');
    expect(result.entries[0]?.item.hasSla).toBe(false);
    expect(result.entries[0]?.governingTimer).toBeNull();
    expect(rows).toEqual(before);
  });

  it('orders two approaching entries by the smaller time to breach', () => {
    const rows = [
      entry('thirty-item', 'approaching', true, '2026-01-01T00:00:00Z', null, 30),
      entry('ten-item', 'approaching', true, '2026-01-02T00:00:00Z', null, 10),
    ];
    const before = structuredClone(rows);
    const result = observeWorklistPriority(rows);
    expect(result).toEqual({ status: 'observed', entries: [rows[1], rows[0]] });
    expect(rows).toEqual(before);
  });

  it('orders two none entries with null breach time by the earlier due instant', () => {
    const rows = [
      entry('february-item', 'none', false, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', null),
      entry('january-item', 'none', false, '2026-01-20T00:00:00Z', '2026-01-15T00:00:00Z', null),
    ];
    const before = structuredClone(rows);
    const result = observeWorklistPriority(rows);
    expect(result).toEqual({ status: 'observed', entries: [rows[1], rows[0]] });
    if (result.status !== 'observed') throw new Error('expected observed entries');
    expect(ids(result.entries)).toEqual(['january-item', 'february-item']);
    expect(rows).toEqual(before);
  });

  it('breaks equal due instants by earlier openedAt, then by workItemId', () => {
    const rows = [
      entry('a-later', 'none', false, '2026-01-02T00:00:00Z', '2026-01-15T00:00:00Z', null),
      entry('z-earlier', 'none', false, '2026-01-01T00:00:00Z', '2026-01-15T00:00:00Z', null),
      entry('m-earlier', 'none', false, '2026-01-01T00:00:00Z', '2026-01-15T00:00:00Z', null),
    ];
    const before = structuredClone(rows);
    const result = observeWorklistPriority(rows);
    expect(result).toEqual({ status: 'observed', entries: [rows[2], rows[1], rows[0]] });
    if (result.status !== 'observed') throw new Error('expected observed entries');
    expect(ids(result.entries)).toEqual(['m-earlier', 'z-earlier', 'a-later']);
    expect(rows).toEqual(before);
  });

  it('refuses an unknown slaState before the sort and leaves the input order', () => {
    const rows = [
      entry('keep-item', 'none', false, '2026-01-01T00:00:00Z', null, null),
      {
        ...entry('bad-item', 'none', false, '2026-01-02T00:00:00Z', null, null),
        slaState: 'late',
      },
      entry('tail-item', 'approaching', true, '2026-01-03T00:00:00Z', null, 10),
    ];
    const before = structuredClone(rows);
    const spy = vi.spyOn(worklist, 'prioritizeWorklist');
    const result = observeWorklistPriority(rows);
    expect(result).toEqual({ status: 'refused', code: 'invalid-priority' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(spy).not.toHaveBeenCalled();
    expect(rows).toEqual(before);
    expect(ids(rows)).toEqual(['keep-item', 'bad-item', 'tail-item']);
    spy.mockRestore();
  });
});

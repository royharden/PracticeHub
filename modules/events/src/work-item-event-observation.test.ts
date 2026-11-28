import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { SlaError } from './sla.js';
import { observeWorkItemEvent } from './work-item-event-observation.js';
import * as workitem from './workitem.js';

const WHEN = '2026-01-01T00:01:00Z';

function starting(): workitem.WorkItem {
  return workitem.initialWorkItem({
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
  });
}

function event(
  eventType: workitem.WorkItemEventType,
  eventSeq = 1,
  extra: Partial<workitem.WorkItemEvent> = {},
): workitem.WorkItemEvent {
  return {
    workItemId: 'synthetic-item',
    eventSeq,
    eventType,
    occurredAt: WHEN,
    ...extra,
  };
}

describe('observeWorkItemEvent', () => {
  it('calls the real one-event helper and does not copy its switch or fold a log', () => {
    const source = readFileSync(
      new URL('./work-item-event-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('applyWorkItemEvent');
    expect(source).not.toContain('foldWorkItem');
    expect(source).not.toContain('foldTimers');
    expect(source).not.toContain('isClaimable');
    expect(source).not.toContain('initialWorkItem');
    expect(source).not.toContain('switch');
    expect(source).not.toContain('toOwnerRef');
    expect(source).not.toContain('contextPackage');
    expect(source).not.toContain('holding_reply');
    expect(source).not.toContain('lastEventSeq');
    expect(source).not.toContain('ownerRef');
    expect(source).not.toContain('firstOwnedAt');
  });

  it('observes assignment onto the open projection', () => {
    const item = starting();
    expect(item.status).toBe('unmatched');
    expect(item.ownerRef).toBeNull();
    expect(item.poolId).toBe('synthetic-pool');
    expect(item.priority).toBe('normal');
    expect(item.escalated).toBe(false);
    expect(item.firstOwnedAt).toBeNull();
    expect(item.lastEventSeq).toBe(0);
    expect(item.hasSla).toBe(true);
    const happened = event('assigned', 1, { toOwnerRef: 'synthetic-owner' });
    const result = observeWorkItemEvent(item, happened);
    expect(result).toEqual({
      status: 'observed',
      item: workitem.applyWorkItemEvent(item, happened),
    });
    if (result.status === 'observed') {
      expect(result.item.ownerRef).toBe('synthetic-owner');
      expect(result.item.status).toBe('open');
      expect(result.item.poolId).toBeNull();
      expect(result.item.firstOwnedAt).toBe(WHEN);
      expect(result.item.lastEventSeq).toBe(1);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.keys(result).sort()).toEqual(['item', 'status']);
    }
  });

  it('leaves the owner unset for a holding reply and records one sequence', () => {
    const item = starting();
    const happened = event('holding_reply');
    const result = observeWorkItemEvent(item, happened);
    expect(result).toEqual({
      status: 'observed',
      item: workitem.applyWorkItemEvent(item, happened),
    });
    if (result.status === 'observed') {
      expect(result.item.ownerRef).toBeNull();
      expect(result.item.status).toBe('unmatched');
      expect(result.item.lastEventSeq).toBe(1);
      expect(result.item.escalated).toBe(false);
      expect(result.item.priority).toBe('normal');
      expect(result.item.poolId).toBe('synthetic-pool');
      expect(result.item.firstOwnedAt).toBeNull();
    }
  });

  it('records escalation without setting an owner', () => {
    const item = starting();
    const happened = event('escalated');
    const result = observeWorkItemEvent(item, happened);
    expect(result).toEqual({
      status: 'observed',
      item: workitem.applyWorkItemEvent(item, happened),
    });
    if (result.status === 'observed') {
      expect(result.item.escalated).toBe(true);
      expect(result.item.priority).toBe('high');
      expect(result.item.ownerRef).toBeNull();
      expect(result.item.status).toBe('unmatched');
      expect(result.item.lastEventSeq).toBe(1);
    }
  });

  it('refuses the three producer failures without a partial item or exception text', () => {
    const cases = [
      event('assigned', 2, { toOwnerRef: 'synthetic-owner' }),
      event('assigned'),
      event('claimed', 1, { toOwnerRef: 'synthetic-owner' }),
    ];
    const messages = cases.map((happened) => {
      let message = '';
      try {
        workitem.applyWorkItemEvent(starting(), happened);
      } catch (error) {
        expect(error).toBeInstanceOf(SlaError);
        message = error instanceof SlaError ? error.message : '';
      }
      expect(message.length).toBeGreaterThan(0);
      return message;
    });
    const apply = vi.spyOn(workitem, 'applyWorkItemEvent');
    const fold = vi.spyOn(workitem, 'foldWorkItem');
    const timers = vi.spyOn(workitem, 'foldTimers');
    const claimable = vi.spyOn(workitem, 'isClaimable');
    try {
      cases.forEach((happened, index) => {
        apply.mockClear();
        const result = observeWorkItemEvent(starting(), happened);
        expect(result).toEqual({ status: 'refused', code: 'invalid-event' });
        expect(Object.hasOwn(result, 'item')).toBe(false);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(apply).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        const message = messages[index] ?? '';
        expect(encoded).not.toContain(message);
        expect(encoded).not.toContain('synthetic-item');
        expect(encoded).not.toContain('synthetic-owner');
      });
      expect(fold).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
      expect(claimable).not.toHaveBeenCalled();
    } finally {
      apply.mockRestore();
      fold.mockRestore();
      timers.mockRestore();
      claimable.mockRestore();
    }
  });

  it('returns the helper object once and does not fold', () => {
    const item = starting();
    const happened = event('assigned', 1, { toOwnerRef: 'synthetic-owner' });
    const apply = vi.spyOn(workitem, 'applyWorkItemEvent');
    const fold = vi.spyOn(workitem, 'foldWorkItem');
    const timers = vi.spyOn(workitem, 'foldTimers');
    const claimable = vi.spyOn(workitem, 'isClaimable');
    try {
      const result = observeWorkItemEvent(item, happened);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(fold).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
      expect(claimable).not.toHaveBeenCalled();
      if (result.status === 'observed') {
        expect(result.item).toBe(apply.mock.results[0]?.value);
      }
    } finally {
      apply.mockRestore();
      fold.mockRestore();
      timers.mockRestore();
      claimable.mockRestore();
    }
  });

  it('does not mutate the item or the event', () => {
    const item = { ...starting() };
    const happened = {
      workItemId: 'synthetic-item',
      eventSeq: 1,
      eventType: 'assigned' as const,
      occurredAt: WHEN,
      toOwnerRef: 'synthetic-owner',
    };
    const beforeItem = JSON.stringify(item);
    const beforeEvent = JSON.stringify(happened);
    const result = observeWorkItemEvent(item, happened);
    item.poolId = 'changed-pool';
    happened.toOwnerRef = 'changed-owner';
    expect(result).toEqual({
      status: 'observed',
      item: workitem.applyWorkItemEvent(JSON.parse(beforeItem), JSON.parse(beforeEvent)),
    });
    expect(item.poolId).toBe('changed-pool');
    expect(happened.toOwnerRef).toBe('changed-owner');
    expect(JSON.parse(beforeItem).poolId).toBe('synthetic-pool');
    expect(JSON.parse(beforeItem).lastEventSeq).toBe(0);
  });
});

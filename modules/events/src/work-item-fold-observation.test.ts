import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeWorkItemFold } from './work-item-fold-observation.js';
import { foldWorkItem, type WorkItemEvent, type WorkItemOpen } from './workitem.js';

const privateText = 'private-fold-error-text';

function openDescriptor(workItemId = 'synthetic-item'): WorkItemOpen {
  return {
    workItemId,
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
}

function event(
  eventSeq: number,
  eventType: WorkItemEvent['eventType'],
  overrides: Partial<WorkItemEvent> = {},
  workItemId = 'synthetic-item',
): WorkItemEvent {
  return {
    workItemId,
    eventSeq,
    eventType,
    occurredAt: `2026-01-01T00:0${eventSeq}:00Z`,
    actorRef: 'synthetic-actor',
    ...overrides,
  };
}

function log(): WorkItemEvent[] {
  return [
    event(1, 'assigned', { toOwnerRef: 'synthetic-owner' }),
    event(2, 'reassigned', {
      toOwnerRef: 'synthetic-next',
      contextPackage: { timerState: [] },
    }),
    event(3, 'holding_reply'),
    event(4, 'escalated'),
  ];
}

describe('work item fold observation', () => {
  it('calls the real fold and does not claim or copy ownership rules', () => {
    const source = readFileSync(
      new URL('./work-item-fold-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('foldWorkItem');
    expect(source).not.toContain('isClaimable');
    expect(source).not.toContain('foldTimers');
    expect(source).not.toContain('initialWorkItem');
    expect(source).not.toContain('synthetic-owner');
  });

  it('observes the folded owner, watcher, and escalation', () => {
    const open = openDescriptor();
    const events = log();
    const before = JSON.stringify({ open, events });
    const eventList = events;
    const result = observeWorkItemFold(open, events);
    const folded = foldWorkItem(open, events);
    expect(result).toEqual({ status: 'observed', item: folded });
    if (result.status === 'observed') {
      expect(result.item).toMatchObject({
        ownerRef: 'synthetic-next',
        watchers: ['synthetic-owner'],
        status: 'open',
        firstOwnedAt: '2026-01-01T00:01:00Z',
        poolId: null,
        escalated: true,
        priority: 'high',
        lastEventSeq: 4,
      });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.item)).toBe(true);
      expect(Object.isFrozen(result.item.watchers)).toBe(true);
    }
    expect(JSON.stringify({ open, events })).toBe(before);
    expect(events).toBe(eventList);
  });

  it('refuses a sequence gap and omits the helper text', () => {
    const open = openDescriptor(privateText);
    const events = [event(2, 'assigned', { toOwnerRef: 'synthetic-owner' }, privateText)];
    const result = observeWorkItemFold(open, events);
    expect(result).toEqual({ status: 'refused', code: 'invalid-work-item' });
    expect(Object.hasOwn(result, 'item')).toBe(false);
    expect(JSON.stringify(result)).not.toContain(privateText);
    expect(JSON.stringify(result)).not.toContain('out of order');
  });

  it('refuses an assignment with no owner and a claim with no context package', () => {
    const open = openDescriptor(privateText);
    const missingOwner = observeWorkItemFold(open, [event(1, 'assigned', {}, privateText)]);
    const missingContext = observeWorkItemFold(open, [
      event(1, 'claimed', { toOwnerRef: 'synthetic-owner' }, privateText),
    ]);
    expect(missingOwner).toEqual({ status: 'refused', code: 'invalid-work-item' });
    expect(missingContext).toEqual({ status: 'refused', code: 'invalid-work-item' });
    const encoded = JSON.stringify({ missingOwner, missingContext });
    expect(encoded).not.toContain(privateText);
    expect(encoded).not.toContain('toOwnerRef');
    expect(encoded).not.toContain('context package');
    expect(Object.hasOwn(missingOwner, 'item')).toBe(false);
  });
});

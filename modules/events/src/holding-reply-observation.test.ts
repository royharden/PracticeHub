import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeHoldingReply } from './holding-reply-observation.js';
import { holdingReplyEvents } from './workitem.js';
import * as workitem from './workitem.js';

const occurredAt = '2026-01-01T00:10:00Z';
const resolutionDueAt = '2026-01-01T04:00:00Z';

function request(baseSeq: number) {
  return {
    workItemId: 'synthetic-item',
    baseSeq,
    occurredAt,
    actorRef: 'synthetic-actor',
    resolutionDueAt,
  };
}

describe('holding-reply observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls holdingReplyEvents and does not build the events', () => {
    const source = readFileSync(new URL('./holding-reply-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('holdingReplyEvents');
    expect(source).not.toContain('holding_reply');
    expect(source).not.toContain('timer_paused');
    expect(source).not.toContain('timer_started');
    expect(source).not.toContain('foldTimers');
    expect(source).not.toContain('foldWorkItem');
    expect(source).not.toContain('isClaimable');
    expect(source).not.toContain('toOwnerRef');
  });

  it('records the three producer events for baseSeq 4', () => {
    const input = request(4);
    const before = structuredClone(input);
    const expected = holdingReplyEvents(input);
    const producer = vi.spyOn(workitem, 'holdingReplyEvents');
    const foldTimers = vi.spyOn(workitem, 'foldTimers');
    const foldWorkItem = vi.spyOn(workitem, 'foldWorkItem');
    const claimable = vi.spyOn(workitem, 'isClaimable');

    const result = observeHoldingReply(input);

    expect(expected).toHaveLength(3);
    expect(result).toEqual({ status: 'observed', events: expected });
    if (result.status !== 'observed') throw new Error('expected observed events');
    expect(result.events).toHaveLength(3);
    expect(result.events[0]).toMatchObject({
      eventType: 'holding_reply',
      eventSeq: 5,
      actorRef: 'synthetic-actor',
      occurredAt,
      workItemId: 'synthetic-item',
    });
    expect(result.events[1]).toMatchObject({
      eventType: 'timer_paused',
      eventSeq: 6,
      timerType: 'next_response',
      occurredAt,
    });
    expect(result.events[2]).toMatchObject({
      eventType: 'timer_started',
      eventSeq: 7,
      timerType: 'resolution',
      dueAt: resolutionDueAt,
      occurredAt,
    });
    for (const event of result.events) {
      expect(event).not.toHaveProperty('toOwnerRef');
    }
    expect(Object.isFrozen(result)).toBe(true);
    expect(result).not.toHaveProperty('ownerRef');
    expect(input).toEqual(before);
    input.baseSeq = 0;
    expect(result.events[0]).toMatchObject({ eventSeq: 5 });
    expect(producer).toHaveBeenCalledTimes(1);
    expect(foldTimers).not.toHaveBeenCalled();
    expect(foldWorkItem).not.toHaveBeenCalled();
    expect(claimable).not.toHaveBeenCalled();
  });

  it('records seq 1 through 3 when baseSeq is 0 and pauses next_response only', () => {
    const input = request(0);
    const expected = holdingReplyEvents(input);
    const result = observeHoldingReply(input);
    expect(result).toEqual({ status: 'observed', events: expected });
    if (result.status !== 'observed') throw new Error('expected observed events');
    expect(result.events.map((event) => event.eventSeq)).toEqual([1, 2, 3]);
    expect(result.events.map((event) => event.eventType)).toEqual([
      'holding_reply',
      'timer_paused',
      'timer_started',
    ]);
    const paused = result.events.filter((event) => event.eventType === 'timer_paused');
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ timerType: 'next_response' });
    expect(result.events[2]).toMatchObject({ timerType: 'resolution' });
  });

  it('refuses an invalid holding reply before calling the producer', () => {
    const producer = vi.spyOn(workitem, 'holdingReplyEvents');
    const cases: readonly unknown[] = [
      null,
      [],
      { ...request(4), baseSeq: -1 },
      { ...request(4), baseSeq: 1.5 },
      { ...request(4), baseSeq: Number.NaN },
      { ...request(4), occurredAt: '2026-01-01T00:10:00+00:00' },
      { ...request(4), resolutionDueAt: 'tomorrow' },
      { ...request(4), workItemId: '   ' },
      { ...request(4), actorRef: '' },
    ];
    for (const input of cases) {
      const result = observeHoldingReply(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-holding-reply' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('events');
      expect(result).not.toHaveProperty('ownerRef');
    }
    const refusedInput = request(-1);
    const snapshot = structuredClone(refusedInput);
    observeHoldingReply(refusedInput);
    expect(refusedInput).toEqual(snapshot);
    expect(producer).not.toHaveBeenCalled();
  });
});

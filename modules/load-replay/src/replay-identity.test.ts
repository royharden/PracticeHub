import { describe, expect, it } from 'vitest';

import { flushOutageBacklog, generateLoad, replayTwice } from './replay.js';
import { LoadReplayRefusal, type ReplayEvent } from './types.js';

const event = (id = 'same', contract: ReplayEvent['contract'] = 'consent-ledger'): ReplayEvent => ({
  id,
  contract,
  synthetic: true,
});
const untyped = (value: unknown): readonly ReplayEvent[] => value as readonly ReplayEvent[];

function expectRefusal(run: () => unknown): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LoadReplayRefusal);
  expect((caught as Error).message.length).toBeLessThanOrEqual(100);
  expect((caught as Error).message).not.toContain('private-probe');
}

describe('legacy replay exact contract identity', () => {
  it('keeps equal IDs from different contracts and drops only equal tuples in first-seen order', () => {
    // what_bug_this_catches: a bare-ID Set silently loses a different contract's event.
    const events = [event(), event('other', 'sla-engine'), event('same', 'sla-engine'), event()];
    expect(flushOutageBacklog(events)).toEqual({
      applied: ['same', 'other', 'same'],
      duplicatesDropped: 1,
      lost: 0,
      synthetic: true,
    });
    expect(replayTwice(events)).toEqual({
      first: ['same', 'other', 'same', 'same'],
      second: ['same', 'other', 'same', 'same'],
    });
  });

  it('preserves exact punctuation, Unicode, prototype-like and padded ID strings', () => {
    const ids = [
      'a:b',
      '["sla-engine","a:b"]',
      'a\u0000b',
      '__proto__',
      'constructor',
      'é',
      'é',
      ' same ',
      'same',
    ];
    const events = ids.flatMap((id) => [event(id), event(id, 'sla-engine')]);
    expect(flushOutageBacklog([...events, ...events])).toEqual({
      applied: ids.flatMap((id) => [id, id]),
      duplicatesDropped: events.length,
      lost: 0,
      synthetic: true,
    });
  });

  it('accepts all five known contracts and normal generated load without mutating frozen input', () => {
    const events = Object.freeze(
      [
        ...generateLoad('consent-ledger', 2),
        ...generateLoad('sla-engine', 2),
        event('same', 'entitlement-ledger'),
        event('same', 'mpi-merge-queues'),
        event('same', 'possible-match-search-p95'),
      ].map((value) => Object.freeze(value)),
    );
    const before = JSON.stringify(events);
    expect(flushOutageBacklog([...events, ...events]).applied).toEqual([
      'consent-ledger:0',
      'consent-ledger:1',
      'consent-ledger:2',
      'consent-ledger:3',
      'sla-engine:0',
      'sla-engine:1',
      'sla-engine:2',
      'sla-engine:3',
      'same',
      'same',
      'same',
    ]);
    expect(replayTwice(events).first).toHaveLength(11);
    expect(JSON.stringify(events)).toBe(before);
    expect(flushOutageBacklog([])).toEqual({
      applied: [],
      duplicatesDropped: 0,
      lost: 0,
      synthetic: true,
    });
  });
});

for (const [name, consume] of [
  ['flush', flushOutageBacklog],
  ['replayTwice', replayTwice],
] as const) {
  describe(`${name} runtime synthetic boundary`, () => {
    it.each([
      ['false synthetic', [{ ...event(), synthetic: false }]],
      ['missing synthetic', [{ id: 'same', contract: 'consent-ledger' }]],
      ['unknown contract', [{ ...event(), contract: 'private-probe' }]],
      ['non-string ID', [{ ...event(), id: 1 }]],
      ['empty ID', [event('')]],
      ['whitespace-only ID', [event(' \t')]],
      ['null record', [null]],
      ['primitive record', ['private-probe']],
      ['array record', [[]]],
      ['nonplain record', [new Date(0)]],
      ['sparse array', new Array(1)],
      ['null outer', null],
      ['nonarray outer', { 0: event(), length: 1 }],
    ])('refuses %s with a bounded domain error', (_label, value) => {
      expectRefusal(() => consume(untyped(value)));
    });

    it('refuses inherited required fields and accepts plain null-prototype records', () => {
      expectRefusal(() => consume(untyped([Object.create(event())])));
      const plain = Object.assign(Object.create(null) as object, event());
      expect(() => consume(untyped([plain]))).not.toThrow();
    });

    it('does not invoke input field getters or inherited array methods', () => {
      let getterCalls = 0;
      const accessor = Object.defineProperty({ ...event() }, 'id', {
        get() {
          getterCalls += 1;
          throw new Error('private-probe');
        },
      });
      expectRefusal(() => consume(untyped([accessor])));
      expect(getterCalls).toBe(0);
      const values = [event()];
      Object.defineProperty(values, 'map', {
        value: () => {
          throw new Error('private-probe');
        },
      });
      expect(() => consume(values)).not.toThrow();
    });

    it('refuses accessor array elements without invoking them and validates later entries', () => {
      let getterCalls = 0;
      const values = [event()];
      Object.defineProperty(values, '0', {
        get() {
          getterCalls += 1;
          return event();
        },
      });
      expectRefusal(() => consume(values));
      expect(getterCalls).toBe(0);
      expectRefusal(() => consume(untyped([event(), { ...event('later'), synthetic: false }])));
    });

    it('converts throwing and revoked proxy access to bounded domain refusal', () => {
      const proxy = new Proxy(event(), {
        getPrototypeOf() {
          throw new Error('private-probe'.repeat(500));
        },
      });
      expectRefusal(() => consume([proxy]));
      const revoked = Proxy.revocable([event()], {});
      revoked.revoke();
      expectRefusal(() => consume(revoked.proxy));
    });
  });
}

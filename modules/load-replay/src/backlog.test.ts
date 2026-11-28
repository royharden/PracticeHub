import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  generateOutageLoad,
  maxBacklogEvents,
  maxPayloadCodeUnits,
  maxReplayOffers,
  verifyReplayEffects,
  virtualHourMs,
  VirtualReplayBacklog,
} from './backlog.js';
import { RecordingDrillRegistry, RecordingReplayEffects } from './doubles.js';
import {
  replayEffectPortVersion,
  type DrillRegistryDouble,
  type ReplayEffectPort,
} from './ports.js';
import {
  backlogContracts,
  LoadReplayRefusal,
  type BacklogContract,
  type BacklogEvent,
} from './types.js';
import { runVirtualStressTable } from './virtual-stress.js';

const recoveryAtMs = 72 * virtualHourMs;
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/WP-122.VIRTUAL.json', import.meta.url), 'utf8'),
) as {
  readonly cases: readonly {
    readonly contract: BacklogContract;
    readonly baselinePerHour: number;
    readonly expectedEffects: number;
  }[];
};

function envelope(sequence: number): BacklogEvent {
  return {
    id: `consent-change-${sequence}`,
    contract: 'consent-ledger',
    sequence,
    occurredAtMs: 0,
    payload: `subject-${sequence}:consent-revoked:revision-${sequence}`,
    synthetic: true,
  };
}

describe('WP-122 finite virtual outage and recovery', () => {
  it.each(fixture.cases)(
    '$contract retains 2x hourly payloads through 72 virtual hours and two duplicate replays',
    ({ contract, baselinePerHour, expectedEffects }) => {
      const events = generateOutageLoad(contract, baselinePerHour);
      const port = new RecordingReplayEffects();
      const queue = new VirtualReplayBacklog(contract, port);
      expect(events).toHaveLength(expectedEffects);
      const perHour = baselinePerHour * 2;
      for (let hour = 0; hour < 72; hour += 1) {
        queue.advanceTo(hour * virtualHourMs);
        const arrivals = events.slice(hour * perHour, (hour + 1) * perHour);
        queue.enqueue([...arrivals, ...arrivals]);
        expect(queue.flush()).toEqual([]);
        expect(port.effects).toEqual([]);
      }
      expect(port.attempts).toBe(0);
      expect(queue.snapshot().pending).toBe(expectedEffects);
      queue.advanceTo(recoveryAtMs);
      queue.setAvailable(true);
      queue.flush();
      expect(port.effects).toEqual(
        events.map((event) => ({ ...event, appliedAtMs: recoveryAtMs })),
      );
      const first = port.effects[0];
      expect(first?.payload).toBe(`synthetic:${contract}:subject-0:revision-0`);
      expect(first?.sequence).toBe(0);
      queue.enqueue(events);
      expect(queue.flush()).toEqual([]);
      expect(port.attempts).toBe(expectedEffects);
      expect(queue.snapshot()).toMatchObject({
        virtualNowMs: recoveryAtMs,
        offered: expectedEffects * 3,
        unique: expectedEffects,
        pending: 0,
        duplicatesDropped: expectedEffects * 2,
      });
      expect(verifyReplayEffects(events, port.effects, recoveryAtMs)).toEqual({
        expected: expectedEffects,
        applied: expectedEffects,
        lost: 0,
        duplicateEffects: 0,
        payloadAndOrderVerified: true,
      });
    },
  );

  it('recovers a committed effect whose acknowledgement was lost, without repeating that effect', () => {
    const recorded = new RecordingReplayEffects();
    let loseAcknowledgement = true;
    const port: ReplayEffectPort = {
      interfaceVersion: replayEffectPortVersion,
      apply(event, now) {
        const effect = recorded.apply(event, now);
        if (event.sequence === 1 && loseAcknowledgement) {
          loseAcknowledgement = false;
          throw new Error('acknowledgement lost after commit');
        }
        return effect;
      },
    };
    const events = [envelope(0), envelope(1), envelope(2)];
    const queue = new VirtualReplayBacklog('consent-ledger', port);
    queue.enqueue(events);
    queue.advanceTo(recoveryAtMs);
    queue.setAvailable(true);
    expect(() => queue.flush()).toThrow('acknowledgement lost after commit');
    expect(recorded.effects.map((effect) => effect.sequence)).toEqual([0, 1]);
    expect(queue.snapshot().pending).toBe(2);
    queue.advanceTo(recoveryAtMs + 1);
    queue.flush();
    expect(recorded.attempts).toBe(4);
    expect(recorded.effects.map((effect) => effect.payload)).toEqual(
      events.map((event) => event.payload),
    );
    expect(recorded.effects.map((effect) => effect.sequence)).toEqual([0, 1, 2]);
    expect(queue.snapshot().pending).toBe(0);
    expect(verifyReplayEffects(events, recorded.effects, recoveryAtMs).duplicateEffects).toBe(0);
  });

  it('refuses a delayed second event receipt that predates its own first attempt', () => {
    const attempts: Array<{ sequence: number; atMs: number }> = [];
    const queue = new VirtualReplayBacklog('consent-ledger', {
      interfaceVersion: replayEffectPortVersion,
      apply(event, now) {
        attempts.push({ sequence: event.sequence, atMs: now });
        return { ...event, appliedAtMs: 0 };
      },
    });
    queue.setAvailable(true);
    queue.enqueue([envelope(0)]);
    expect(queue.flush()).toEqual([{ ...envelope(0), appliedAtMs: 0 }]);
    queue.advanceTo(100);
    queue.enqueue([envelope(1)]);
    // what_bug_this_catches: event 0's attempt at 0 must not relax event 1's bound at 100.
    expect(() => queue.flush()).toThrow('acknowledgement');
    expect(attempts).toEqual([
      { sequence: 0, atMs: 0 },
      { sequence: 1, atMs: 100 },
    ]);
    expect(queue.snapshot()).toMatchObject({
      pending: 1,
      acknowledged: [{ ...envelope(0), appliedAtMs: 0 }],
    });
  });

  it('retains the first attempt through throws and malformed retries, then isolates the next identity', () => {
    const recorded = new RecordingReplayEffects();
    const attempts: Array<{ sequence: number; atMs: number }> = [];
    const queue = new VirtualReplayBacklog('consent-ledger', {
      interfaceVersion: replayEffectPortVersion,
      apply(event, now) {
        attempts.push({ sequence: event.sequence, atMs: now });
        const effect = recorded.apply(event, now);
        if (now === 100) throw new Error('acknowledgement lost after commit');
        if (now === 200) return { ...effect, appliedAtMs: 99 };
        if (now === 400) return { ...effect, appliedAtMs: 100 };
        return effect;
      },
    });
    queue.enqueue([envelope(0)]);
    queue.setAvailable(true);
    queue.advanceTo(100);
    expect(() => queue.flush()).toThrow('acknowledgement lost after commit');
    expect(queue.snapshot()).toMatchObject({ pending: 1, acknowledged: [] });
    queue.advanceTo(200);
    expect(() => queue.flush()).toThrow('acknowledgement does not match');
    expect(queue.snapshot()).toMatchObject({ pending: 1, acknowledged: [] });
    queue.advanceTo(300);
    // what_bug_this_catches: a real effect committed on the first attempt remains valid after both failures.
    expect(queue.flush()).toEqual([{ ...envelope(0), appliedAtMs: 100 }]);
    expect(recorded.effects).toEqual([{ ...envelope(0), appliedAtMs: 100 }]);
    queue.advanceTo(400);
    queue.enqueue([envelope(1)]);
    expect(() => queue.flush()).toThrow('acknowledgement does not match');
    expect(queue.snapshot().pending).toBe(1);
    queue.advanceTo(500);
    expect(queue.flush()).toEqual([{ ...envelope(1), appliedAtMs: 400 }]);
    expect(attempts).toEqual([
      { sequence: 0, atMs: 100 },
      { sequence: 0, atMs: 200 },
      { sequence: 0, atMs: 300 },
      { sequence: 1, atMs: 400 },
      { sequence: 1, atMs: 500 },
    ]);
    expect(recorded.attempts).toBe(5);
    expect(recorded.effects).toEqual([
      { ...envelope(0), appliedAtMs: 100 },
      { ...envelope(1), appliedAtMs: 400 },
    ]);
    expect(queue.snapshot()).toMatchObject({ pending: 0, acknowledged: recorded.effects });
  });

  it('orders out-of-order arrivals and blocks a sequence gap without applying later events', () => {
    const port = new RecordingReplayEffects();
    const queue = new VirtualReplayBacklog('consent-ledger', port);
    queue.enqueue([envelope(2), envelope(1)]);
    queue.setAvailable(true);
    expect(() => queue.flush()).toThrow('sequence gap');
    expect(port.effects).toEqual([]);
    expect(queue.snapshot().pending).toBe(2);
    queue.enqueue([envelope(0)]);
    queue.flush();
    expect(port.effects.map((effect) => effect.sequence)).toEqual([0, 1, 2]);
  });

  it('refuses changed duplicate payloads atomically, preserving the original pending event', () => {
    const port = new RecordingReplayEffects();
    const queue = new VirtualReplayBacklog('consent-ledger', port);
    queue.enqueue([envelope(0)]);
    expect(() =>
      queue.enqueue([envelope(1), { ...envelope(0), payload: 'consent-granted' }]),
    ).toThrow('different content');
    expect(queue.snapshot()).toMatchObject({ offered: 1, unique: 1, pending: 1 });
    queue.setAvailable(true);
    queue.flush();
    expect(port.effects.map((effect) => effect.payload)).toEqual([
      'subject-0:consent-revoked:revision-0',
    ]);
  });

  it('refuses a conflicting sequence before any batch event is admitted', () => {
    const queue = new VirtualReplayBacklog('consent-ledger', new RecordingReplayEffects());
    expect(() => queue.enqueue([envelope(0), { ...envelope(0), id: 'another-id' }])).toThrow(
      'sequence reused',
    );
    expect(queue.snapshot()).toMatchObject({ offered: 0, unique: 0, pending: 0 });
  });

  it('snapshots caller content so later mutation cannot alter a queued effect', () => {
    const port = new RecordingReplayEffects();
    const queue = new VirtualReplayBacklog('consent-ledger', port);
    const event = { ...envelope(0) };
    queue.enqueue([event]);
    event.payload = 'mutated after enqueue';
    queue.setAvailable(true);
    queue.flush();
    expect(port.effects[0]?.payload).toBe('subject-0:consent-revoked:revision-0');
  });

  it('projects only canonical envelope fields before passing queued content to the effect port', () => {
    const received: BacklogEvent[] = [];
    const port = new RecordingReplayEffects();
    const queue = new VirtualReplayBacklog('consent-ledger', {
      interfaceVersion: replayEffectPortVersion,
      apply(event, now) {
        received.push(event);
        return port.apply(event, now);
      },
    });
    const event = {
      ...envelope(0),
      unchecked: 'x'.repeat(4_096),
      nested: { value: 'caller-owned' },
    };
    queue.enqueue([event]);
    event.nested.value = 'mutated';
    queue.setAvailable(true);
    // what_bug_this_catches: unchecked extension strings/references must not survive the queue snapshot.
    expect(queue.flush()).toEqual([{ ...envelope(0), appliedAtMs: 0 }]);
    expect(received).toEqual([envelope(0)]);
    expect(Object.isFrozen(received[0])).toBe(true);
    expect(port.effects).toEqual([{ ...envelope(0), appliedAtMs: 0 }]);
    expect(queue.snapshot().acknowledged).toEqual(port.effects);
  });

  it('keeps a mismatching acknowledgement pending instead of reporting delivery', () => {
    const port: ReplayEffectPort = {
      interfaceVersion: replayEffectPortVersion,
      apply: (event, now) => ({ ...event, payload: 'wrong effect', appliedAtMs: now }),
    };
    const queue = new VirtualReplayBacklog('consent-ledger', port);
    queue.enqueue([envelope(0)]);
    queue.setAvailable(true);
    expect(() => queue.flush()).toThrow('acknowledgement');
    expect(queue.snapshot()).toMatchObject({ pending: 1, acknowledged: [] });
  });

  it('does not accept callback success as proof of an effect log', () => {
    const queue = new VirtualReplayBacklog('consent-ledger', {
      interfaceVersion: replayEffectPortVersion,
      apply: (event, now) => ({ ...event, appliedAtMs: now }),
    });
    queue.enqueue([envelope(0)]);
    queue.setAvailable(true);
    queue.flush();
    expect(queue.snapshot().acknowledged).toHaveLength(1);
    expect(() => verifyReplayEffects([envelope(0)], [], 0)).toThrow('missing');
  });

  it('independently rejects duplicate, altered, out-of-order and pre-recovery effects', () => {
    const events = [envelope(0), envelope(1)];
    const first = { ...envelope(0), appliedAtMs: recoveryAtMs };
    const second = { ...envelope(1), appliedAtMs: recoveryAtMs };
    expect(() => verifyReplayEffects(events, [first, first], recoveryAtMs)).toThrow('duplicate');
    expect(() => verifyReplayEffects(events, [second, first], recoveryAtMs)).toThrow('order');
    expect(() =>
      verifyReplayEffects(events, [first, { ...second, payload: 'altered' }], recoveryAtMs),
    ).toThrow('payload');
    expect(() =>
      verifyReplayEffects(events, [{ ...first, appliedAtMs: 0 }, second], recoveryAtMs),
    ).toThrow('recovery time');
    expect(() => verifyReplayEffects([], [], 0)).toThrow('nonempty');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 15])(
    'refuses a non-finite, fractional or unbounded hourly baseline: %s',
    (baseline) => {
      expect(() => generateOutageLoad('consent-ledger', baseline)).toThrow(LoadReplayRefusal);
    },
  );

  it('refuses backwards/invalid virtual time and future arrivals without changing queue state', () => {
    const queue = new VirtualReplayBacklog('consent-ledger', new RecordingReplayEffects());
    queue.advanceTo(2);
    expect(() => queue.advanceTo(1)).toThrow('backwards');
    expect(() => queue.advanceTo(Number.NaN)).toThrow('safe integer');
    expect(() => queue.enqueue([{ ...envelope(0), occurredAtMs: 3 }])).toThrow('future');
    expect(queue.snapshot()).toMatchObject({ virtualNowMs: 2, offered: 0, pending: 0 });
  });

  it('refuses nonsynthetic, cross-contract and oversized envelopes', () => {
    const queue = new VirtualReplayBacklog('consent-ledger', new RecordingReplayEffects());
    const nonsynthetic = { ...envelope(0), synthetic: false } as unknown as BacklogEvent;
    for (const event of [
      nonsynthetic,
      { ...envelope(0), contract: 'sla-engine' as const },
      { ...envelope(0), payload: 'x'.repeat(maxPayloadCodeUnits + 1) },
      { ...envelope(0), sequence: maxBacklogEvents },
    ]) {
      expect(() => queue.enqueue([event])).toThrow(LoadReplayRefusal);
    }
    expect(queue.snapshot()).toMatchObject({ offered: 0, unique: 0, pending: 0 });
    expect(() =>
      verifyReplayEffects([nonsynthetic], [{ ...nonsynthetic, appliedAtMs: 0 }], 0),
    ).toThrow('synthetic');
  });

  it('bounds duplicate offers while retaining a single pending identity', () => {
    const queue = new VirtualReplayBacklog('consent-ledger', new RecordingReplayEffects());
    queue.enqueue(Array.from({ length: maxReplayOffers }, () => envelope(0)));
    expect(() => queue.enqueue([envelope(0)])).toThrow('offer budget');
    expect(queue.snapshot()).toMatchObject({
      unique: 1,
      offered: maxReplayOffers,
      duplicatesDropped: maxReplayOffers - 1,
      pending: 1,
    });
  });

  it('reports four real synthetic proofs and explicitly marks all production bindings FWD', () => {
    const registry = new RecordingDrillRegistry();
    const rows = runVirtualStressTable(registry, 1);
    expect(rows.map((row) => row.contract)).toEqual(backlogContracts);
    for (const row of rows) {
      expect(row).toMatchObject({
        capability: 'simulated',
        binding: 'RecordingReplayEffects',
        realBinding: 'FWD',
        baselinePerHour: 1,
        loadMultiple: 2,
        virtualOutageHours: 72,
        virtualNowMs: recoveryAtMs,
        unique: 144,
        offered: 432,
        duplicatesDropped: 288,
        pending: 0,
        outageDeliveryAttempts: 0,
        replayDeliveryAttempts: 0,
        proof: {
          expected: 144,
          applied: 144,
          lost: 0,
          duplicateEffects: 0,
          payloadAndOrderVerified: true,
        },
      });
    }
    expect(registry.outcomes).toEqual(
      backlogContracts.map((contract) => ({
        drillId: `wp122:${contract}:virtual-backlog`,
        outcome: 'green',
      })),
    );
  });

  it('records blocked rather than green when the finite stress input is refused', () => {
    const registry = new RecordingDrillRegistry();
    expect(() => runVirtualStressTable(registry, 0)).toThrow(LoadReplayRefusal);
    expect(registry.outcomes).toEqual([
      { drillId: 'wp122:consent-ledger:virtual-backlog', outcome: 'blocked' },
    ]);
  });

  it('refuses an incompatible registry contract before recording an outcome', () => {
    const outcomes: string[] = [];
    const registry = {
      interfaceVersion: 'unbound-live-registry',
      record: (id: string) => outcomes.push(id),
    } as unknown as DrillRegistryDouble;
    expect(() => runVirtualStressTable(registry, 1)).toThrow('registry double contract');
    expect(outcomes).toEqual([]);
  });
});

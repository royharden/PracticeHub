import { describe, expect, it } from 'vitest';
import { VirtualReplayBacklog, verifyReplayEffects } from './backlog.js';
import { RecordingReplayEffects } from './doubles.js';
import { replayEffectPortVersion, type ReplayEffectPort } from './ports.js';
import { flushOutageBacklog, replayTwice } from './replay.js';
import {
  LoadReplayRefusal,
  backlogContracts,
  type BacklogEffect,
  type BacklogEvent,
  type ReplayEvent,
} from './types.js';

// Explicit typed mapping: legacy results do not supply these envelopes or prove effects.
const envelopes: readonly BacklogEvent[] = [
  {
    contract: 'consent-ledger',
    id: 'shared',
    sequence: 0,
    occurredAtMs: 0,
    payload: 'consent-v1',
    synthetic: true,
  },
  {
    contract: 'consent-ledger',
    id: 'consent-next',
    sequence: 1,
    occurredAtMs: 0,
    payload: 'consent-v2',
    synthetic: true,
  },
  {
    contract: 'sla-engine',
    id: 'shared',
    sequence: 0,
    occurredAtMs: 0,
    payload: 'sla-v1',
    synthetic: true,
  },
  {
    contract: 'sla-engine',
    id: 'sla-next',
    sequence: 1,
    occurredAtMs: 0,
    payload: 'sla-v2',
    synthetic: true,
  },
  {
    contract: 'entitlement-ledger',
    id: 'entitlement-first',
    sequence: 0,
    occurredAtMs: 0,
    payload: 'entitlement-v1',
    synthetic: true,
  },
  {
    contract: 'entitlement-ledger',
    id: 'entitlement-next',
    sequence: 1,
    occurredAtMs: 0,
    payload: 'entitlement-v2',
    synthetic: true,
  },
  {
    contract: 'mpi-merge-queues',
    id: 'mpi-first',
    sequence: 0,
    occurredAtMs: 0,
    payload: 'mpi-v1',
    synthetic: true,
  },
  {
    contract: 'mpi-merge-queues',
    id: 'mpi-next',
    sequence: 1,
    occurredAtMs: 0,
    payload: 'mpi-v2',
    synthetic: true,
  },
];
const expectedIds = [
  'shared',
  'consent-next',
  'shared',
  'sla-next',
  'entitlement-first',
  'entitlement-next',
  'mpi-first',
  'mpi-next',
];

describe('PKG12 actual legacy/backlog joined synthetic journey', () => {
  it('preserves eight contract/id tuples through outage, duplicate offers and replay', () => {
    expect(backlogContracts).toEqual([
      'consent-ledger',
      'sla-engine',
      'entitlement-ledger',
      'mpi-merge-queues',
    ]);
    const batch: readonly ReplayEvent[] = [...envelopes, ...envelopes];
    const replayed = replayTwice(batch);
    expect(replayed).toEqual({
      first: [...expectedIds, ...expectedIds],
      second: [...expectedIds, ...expectedIds],
    });
    const legacy = flushOutageBacklog(batch);
    expect(legacy).toEqual({
      applied: expectedIds,
      duplicatesDropped: 8,
      lost: 0,
      synthetic: true,
    });
    // Same bare string appears twice; payload proof below comes from actual ports.
    expect(legacy.applied.filter((id) => id === 'shared')).toHaveLength(2);

    const port = new RecordingReplayEffects();
    const allEffects: BacklogEffect[] = [];
    for (const contract of backlogContracts) {
      const expected = envelopes.filter((event) => event.contract === contract);
      const queue = new VirtualReplayBacklog(contract, port);
      queue.enqueue([...expected, ...expected]);
      expect(queue.flush()).toEqual([]);
      expect(port.effects).toEqual(allEffects);
      expect(queue.snapshot()).toEqual({
        virtualNowMs: 0,
        offered: 4,
        unique: 2,
        duplicatesDropped: 2,
        pending: 2,
        acknowledged: [],
      });
      queue.advanceTo(100);
      queue.setAvailable(true);
      const expectedEffects = expected.map((event) => ({ ...event, appliedAtMs: 100 }));
      expect(queue.flush()).toEqual(expectedEffects);
      allEffects.push(...expectedEffects);
      expect(port.effects).toEqual(allEffects);
      queue.enqueue(expected);
      expect(queue.flush()).toEqual([]);
      expect(queue.snapshot()).toEqual({
        virtualNowMs: 100,
        offered: 6,
        unique: 2,
        duplicatesDropped: 4,
        pending: 0,
        acknowledged: expectedEffects,
      });
      expect(
        verifyReplayEffects(
          expected,
          port.effects.filter((effect) => effect.contract === contract),
          100,
        ),
      ).toEqual({
        expected: 2,
        applied: 2,
        lost: 0,
        duplicateEffects: 0,
        payloadAndOrderVerified: true,
      });
    }
    expect(port.effects).toEqual(envelopes.map((event) => ({ ...event, appliedAtMs: 100 })));
    expect(port.attempts).toBe(8);
    expect(port.effects).toHaveLength(legacy.applied.length);
  });

  it('recovers a committed effect with lost ack and rejects a later identity stale ack', () => {
    const first: BacklogEvent = {
      contract: 'consent-ledger',
      id: 'shared',
      sequence: 0,
      occurredAtMs: 0,
      payload: 'consent-v1',
      synthetic: true,
    };
    const later: BacklogEvent = {
      contract: 'consent-ledger',
      id: 'later',
      sequence: 1,
      occurredAtMs: 150,
      payload: 'consent-v2',
      synthetic: true,
    };
    const committed = new RecordingReplayEffects();
    let loseAck = true;
    let staleAck = true;
    let calls = 0;
    const port: ReplayEffectPort = {
      interfaceVersion: replayEffectPortVersion,
      apply(event, now) {
        calls += 1;
        if (event.id === 'shared') {
          const receipt = committed.apply(event, now);
          if (loseAck) {
            loseAck = false;
            throw new Error('synthetic lost acknowledgement after commit');
          }
          return receipt;
        }
        if (staleAck) return { ...event, appliedAtMs: 175 };
        return committed.apply(event, now);
      },
    };
    const queue = new VirtualReplayBacklog('consent-ledger', port);
    queue.enqueue([first, first]);
    expect(queue.flush()).toEqual([]);
    expect(calls).toBe(0);
    queue.advanceTo(100);
    queue.setAvailable(true);
    expect(() => queue.flush()).toThrow('synthetic lost acknowledgement after commit');
    const firstEffect = { ...first, appliedAtMs: 100 };
    expect(committed.effects).toEqual([firstEffect]);
    expect(queue.snapshot()).toMatchObject({ pending: 1, acknowledged: [] });
    queue.advanceTo(120);
    expect(queue.flush()).toEqual([firstEffect]);
    expect(committed.effects).toEqual([firstEffect]);
    queue.advanceTo(200);
    queue.enqueue([later]);
    // 175 is after occurrence(150) and prior event attempt(100), but before own attempt(200).
    expect(() => queue.flush()).toThrow(LoadReplayRefusal);
    expect(queue.snapshot()).toMatchObject({ pending: 1, acknowledged: [firstEffect] });
    expect(committed.effects).toEqual([firstEffect]);
    staleAck = false;
    queue.advanceTo(220);
    const laterEffect = { ...later, appliedAtMs: 220 };
    expect(queue.flush()).toEqual([laterEffect]);
    expect(committed.effects).toEqual([firstEffect, laterEffect]);
    queue.enqueue([first, later]);
    expect(queue.flush()).toEqual([]);
    expect(queue.snapshot()).toEqual({
      virtualNowMs: 220,
      offered: 5,
      unique: 2,
      duplicatesDropped: 3,
      pending: 0,
      acknowledged: [firstEffect, laterEffect],
    });
    expect(calls).toBe(4);
    expect(verifyReplayEffects([first, later], committed.effects, 100)).toEqual({
      expected: 2,
      applied: 2,
      lost: 0,
      duplicateEffects: 0,
      payloadAndOrderVerified: true,
    });
  });

  it('refuses changed payload and non-synthetic legacy input without changed effects', () => {
    const original: BacklogEvent = {
      contract: 'consent-ledger',
      id: 'shared',
      sequence: 0,
      occurredAtMs: 0,
      payload: 'consent-v1',
      synthetic: true,
    };
    const port = new RecordingReplayEffects();
    const queue = new VirtualReplayBacklog('consent-ledger', port);
    queue.enqueue([original]);
    const before = queue.snapshot();
    expect(() => queue.enqueue([{ ...original, payload: 'changed' }])).toThrow(LoadReplayRefusal);
    expect(queue.snapshot()).toEqual(before);
    expect(port.effects).toEqual([]);
    const invalid = [{ ...original, synthetic: false }] as unknown as readonly ReplayEvent[];
    expect(() => replayTwice(invalid)).toThrow(LoadReplayRefusal);
    expect(() => flushOutageBacklog(invalid)).toThrow(LoadReplayRefusal);
    queue.advanceTo(100);
    queue.setAvailable(true);
    expect(queue.flush()).toEqual([{ ...original, appliedAtMs: 100 }]);
    const after = queue.snapshot();
    expect(() => queue.enqueue([{ ...original, payload: 'changed' }])).toThrow(LoadReplayRefusal);
    expect(queue.snapshot()).toEqual(after);
    expect(port.effects).toEqual([{ ...original, appliedAtMs: 100 }]);
    expect(port.attempts).toBe(1);
    expect(verifyReplayEffects([original], port.effects, 100)).toEqual({
      expected: 1,
      applied: 1,
      lost: 0,
      duplicateEffects: 0,
      payloadAndOrderVerified: true,
    });
  });
});

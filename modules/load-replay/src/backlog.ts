import { outageEquivalentHours, loadMultiple } from './replay.js';
import { replayEffectPortVersion, type ReplayEffectPort } from './ports.js';
import {
  backlogContracts,
  LoadReplayRefusal,
  type BacklogContract,
  type BacklogEffect,
  type BacklogEvent,
} from './types.js';

export const virtualHourMs = 60 * 60 * 1_000;
export const maxBacklogEvents = 2_048;
export const maxReplayOffers = maxBacklogEvents * 4;
export const maxPayloadCodeUnits = 2_048;

function identity(event: BacklogEvent): string {
  return JSON.stringify([
    event.contract,
    event.id,
    event.sequence,
    event.occurredAtMs,
    event.payload,
    event.synthetic,
  ]);
}

function assertTime(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LoadReplayRefusal('virtual time must be a nonnegative safe integer');
  }
}

function assertEnvelope(event: BacklogEvent, contract: BacklogContract): void {
  if (
    !backlogContracts.includes(contract) ||
    event.synthetic !== true ||
    event.contract !== contract ||
    typeof event.id !== 'string' ||
    event.id.length < 1 ||
    event.id.length > 160 ||
    typeof event.payload !== 'string' ||
    event.payload.length < 1 ||
    event.payload.length > maxPayloadCodeUnits ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence < 0 ||
    event.sequence >= maxBacklogEvents
  ) {
    throw new LoadReplayRefusal('invalid synthetic replay envelope');
  }
  assertTime(event.occurredAtMs);
}

export function generateOutageLoad(
  contract: BacklogContract,
  baselinePerHour: number,
): readonly BacklogEvent[] {
  if (
    !backlogContracts.includes(contract) ||
    !Number.isSafeInteger(baselinePerHour) ||
    baselinePerHour < 1 ||
    baselinePerHour > Math.floor(maxBacklogEvents / (outageEquivalentHours * loadMultiple))
  ) {
    throw new LoadReplayRefusal('unsupported contract or unbounded hourly baseline');
  }
  const hourlyCount = baselinePerHour * loadMultiple;
  return Array.from({ length: outageEquivalentHours * hourlyCount }, (_, sequence) =>
    Object.freeze({
      id: `${contract}:${sequence}`,
      contract,
      sequence,
      occurredAtMs: Math.floor(sequence / hourlyCount) * virtualHourMs,
      payload: `synthetic:${contract}:subject-${sequence}:revision-${sequence}`,
      synthetic: true as const,
    }),
  );
}

/** Finite, in-memory simulation. Durable queues and real bindings remain FWD. */
export class VirtualReplayBacklog {
  private nowMs = 0;
  private available = false;
  private firstAttemptAtMs: number | undefined;
  private offered = 0;
  private duplicates = 0;
  private nextSequence = 0;
  private readonly events = new Map<string, BacklogEvent>();
  private readonly sequences = new Map<number, string>();
  private readonly acknowledged = new Map<string, BacklogEffect>();

  public constructor(
    private readonly contract: BacklogContract,
    private readonly port: ReplayEffectPort,
  ) {
    if (!backlogContracts.includes(contract) || port.interfaceVersion !== replayEffectPortVersion) {
      throw new LoadReplayRefusal('unsupported synthetic replay port or contract');
    }
  }

  public advanceTo(virtualNowMs: number): void {
    assertTime(virtualNowMs);
    if (virtualNowMs < this.nowMs) {
      throw new LoadReplayRefusal('virtual clock cannot move backwards');
    }
    this.nowMs = virtualNowMs;
  }

  public setAvailable(available: boolean): void {
    this.available = available;
  }

  /** Validate the entire batch before changing queue state. */
  public enqueue(events: readonly BacklogEvent[]): void {
    if (events.length > maxReplayOffers - this.offered) {
      throw new LoadReplayRefusal('finite replay offer budget exceeded');
    }
    const staged = new Map<string, BacklogEvent>();
    const stagedSequences = new Map<number, string>();
    let duplicates = 0;
    for (const event of events) {
      assertEnvelope(event, this.contract);
      if (event.occurredAtMs > this.nowMs) {
        throw new LoadReplayRefusal('cannot enqueue a future event');
      }
      const prior = this.events.get(event.id) ?? staged.get(event.id);
      if (prior !== undefined) {
        if (identity(prior) !== identity(event)) {
          throw new LoadReplayRefusal('replay id reused with different content');
        }
        duplicates += 1;
        continue;
      }
      const sequenceOwner =
        this.sequences.get(event.sequence) ?? stagedSequences.get(event.sequence);
      if (sequenceOwner !== undefined || event.sequence < this.nextSequence) {
        throw new LoadReplayRefusal('sequence reused by a different replay id');
      }
      staged.set(
        event.id,
        Object.freeze({
          id: event.id,
          contract: event.contract,
          sequence: event.sequence,
          occurredAtMs: event.occurredAtMs,
          payload: event.payload,
          synthetic: event.synthetic,
        }),
      );
      stagedSequences.set(event.sequence, event.id);
    }
    if (this.events.size + staged.size > maxBacklogEvents) {
      throw new LoadReplayRefusal('finite backlog capacity exceeded');
    }
    for (const [id, event] of staged) {
      this.events.set(id, event);
      this.sequences.set(event.sequence, id);
    }
    this.offered += events.length;
    this.duplicates += duplicates;
  }

  public flush(): readonly BacklogEffect[] {
    const delivered: BacklogEffect[] = [];
    if (!this.available) return delivered;
    while (this.acknowledged.size < this.events.size) {
      const id = this.sequences.get(this.nextSequence);
      const event = id === undefined ? undefined : this.events.get(id);
      if (event === undefined) {
        throw new LoadReplayRefusal('sequence gap blocks later effects');
      }
      const firstAttemptAtMs = this.firstAttemptAtMs ?? this.nowMs;
      this.firstAttemptAtMs = firstAttemptAtMs;
      // On throw or malformed acknowledgement this event remains pending. The
      // delivery port must deduplicate a retry even if its prior effect committed.
      const effect = this.port.apply(event, this.nowMs);
      if (
        effect === null ||
        effect === undefined ||
        identity(effect) !== identity(event) ||
        !Number.isSafeInteger(effect.appliedAtMs) ||
        effect.appliedAtMs < Math.max(firstAttemptAtMs, event.occurredAtMs) ||
        effect.appliedAtMs > this.nowMs
      ) {
        throw new LoadReplayRefusal('effect acknowledgement does not match replay identity/time');
      }
      const receipt = Object.freeze({ ...event, appliedAtMs: effect.appliedAtMs });
      this.acknowledged.set(event.id, receipt);
      this.nextSequence += 1;
      // The next identity gets its own lower bound; only retries retain this one.
      this.firstAttemptAtMs = undefined;
      delivered.push(receipt);
    }
    return delivered;
  }

  public snapshot(): {
    readonly virtualNowMs: number;
    readonly offered: number;
    readonly unique: number;
    readonly duplicatesDropped: number;
    readonly pending: number;
    readonly acknowledged: readonly BacklogEffect[];
  } {
    return {
      virtualNowMs: this.nowMs,
      offered: this.offered,
      unique: this.events.size,
      duplicatesDropped: this.duplicates,
      pending: this.events.size - this.acknowledged.size,
      acknowledged: [...this.acknowledged.values()],
    };
  }
}

/** Audit the effect log, not just successful callbacks or returned status. */
export function verifyReplayEffects(
  expected: readonly BacklogEvent[],
  actual: readonly BacklogEffect[],
  recoveryAtMs: number,
): {
  readonly expected: number;
  readonly applied: number;
  readonly lost: number;
  readonly duplicateEffects: number;
  readonly payloadAndOrderVerified: true;
} {
  assertTime(recoveryAtMs);
  if (
    expected.length < 1 ||
    expected.length > maxBacklogEvents ||
    actual.length > maxReplayOffers
  ) {
    throw new LoadReplayRefusal('effect proof needs finite, nonempty expected events');
  }
  const ordered = [...expected].sort((left, right) => left.sequence - right.sequence);
  const contract = ordered[0]?.contract;
  if (contract === undefined) {
    throw new LoadReplayRefusal('effect proof needs an expected contract');
  }
  for (const event of ordered) assertEnvelope(event, contract);
  const key = (event: BacklogEvent): string => JSON.stringify([event.contract, event.id]);
  const expectedKeys = new Set(expected.map(key));
  const actualKeys = new Set(actual.map(key));
  const lost = [...expectedKeys].filter((id) => !actualKeys.has(id)).length;
  const duplicateEffects = actual.length - actualKeys.size;
  if (
    expectedKeys.size !== expected.length ||
    actual.length !== expected.length ||
    lost !== 0 ||
    duplicateEffects !== 0
  ) {
    throw new LoadReplayRefusal('effect log has missing, extra or duplicate effects');
  }
  for (const [index, event] of ordered.entries()) {
    const effect = actual[index];
    if (
      event.sequence !== index ||
      effect === undefined ||
      identity(effect) !== identity(event) ||
      !Number.isSafeInteger(effect.appliedAtMs) ||
      effect.appliedAtMs < Math.max(recoveryAtMs, event.occurredAtMs)
    ) {
      throw new LoadReplayRefusal('effect log payload, order or recovery time mismatch');
    }
  }
  return {
    expected: expected.length,
    applied: actual.length,
    lost,
    duplicateEffects,
    payloadAndOrderVerified: true,
  };
}

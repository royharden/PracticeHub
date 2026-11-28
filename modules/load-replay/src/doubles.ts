import {
  drillRegistryDoubleVersion,
  replayEffectPortVersion,
  type DrillRegistryDouble,
  type ReplayEffectPort,
} from './ports.js';
import { LoadReplayRefusal, type BacklogEffect, type BacklogEvent } from './types.js';

export class RecordingDrillRegistry implements DrillRegistryDouble {
  public readonly interfaceVersion = drillRegistryDoubleVersion;
  public readonly outcomes: Array<{
    readonly drillId: string;
    readonly outcome: 'green' | 'blocked';
  }> = [];
  public record(drillId: string, outcome: 'green' | 'blocked'): void {
    this.outcomes.push({ drillId, outcome });
  }
}

/** Observable, idempotent local effect log. No real ledger/queue is invoked. */
export class RecordingReplayEffects implements ReplayEffectPort {
  public readonly interfaceVersion = replayEffectPortVersion;
  private readonly recorded = new Map<string, BacklogEffect>();
  private calls = 0;

  public get attempts(): number {
    return this.calls;
  }

  public get effects(): readonly BacklogEffect[] {
    return [...this.recorded.values()];
  }

  public apply(event: BacklogEvent, virtualNowMs: number): BacklogEffect {
    this.calls += 1;
    const key = JSON.stringify([event.contract, event.id]);
    const prior = this.recorded.get(key);
    if (prior !== undefined) {
      if (
        prior.sequence !== event.sequence ||
        prior.occurredAtMs !== event.occurredAtMs ||
        prior.payload !== event.payload ||
        prior.synthetic !== event.synthetic
      ) {
        throw new LoadReplayRefusal('effect id reused with different content');
      }
      return prior;
    }
    const effect = Object.freeze({ ...event, appliedAtMs: virtualNowMs });
    this.recorded.set(key, effect);
    return effect;
  }
}

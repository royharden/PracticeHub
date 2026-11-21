import {
  generateOutageLoad,
  maxBacklogEvents,
  maxReplayOffers,
  verifyReplayEffects,
  virtualHourMs,
  VirtualReplayBacklog,
} from './backlog.js';
import { RecordingReplayEffects } from './doubles.js';
import { drillRegistryDoubleVersion, type DrillRegistryDouble } from './ports.js';
import { loadMultiple, outageEquivalentHours } from './replay.js';
import { backlogContracts, LoadReplayRefusal, type BacklogContract } from './types.js';

export interface VirtualStressRow {
  readonly contract: BacklogContract;
  readonly capability: 'simulated';
  readonly binding: 'RecordingReplayEffects';
  readonly realBinding: 'FWD';
  readonly baselinePerHour: number;
  readonly loadMultiple: number;
  readonly virtualOutageHours: number;
  readonly offered: number;
  readonly unique: number;
  readonly duplicatesDropped: number;
  readonly pending: number;
  readonly outageDeliveryAttempts: number;
  readonly replayDeliveryAttempts: number;
  readonly virtualNowMs: number;
  readonly proof: ReturnType<typeof verifyReplayEffects>;
  readonly limits: { readonly uniqueEvents: number; readonly replayOffers: number };
}

/** No timers, host stress, real service calls or wall-clock outage claims. */
export function runVirtualStressTable(
  registry: DrillRegistryDouble,
  baselinePerHour = 1,
): readonly VirtualStressRow[] {
  if (registry.interfaceVersion !== drillRegistryDoubleVersion) {
    throw new LoadReplayRefusal('unsupported drill registry double contract');
  }
  const rows: VirtualStressRow[] = [];
  for (const contract of backlogContracts) {
    const drillId = `wp122:${contract}:virtual-backlog`;
    try {
      const events = generateOutageLoad(contract, baselinePerHour);
      const port = new RecordingReplayEffects();
      const queue = new VirtualReplayBacklog(contract, port);
      const hourlyCount = baselinePerHour * loadMultiple;
      for (let hour = 0; hour < outageEquivalentHours; hour += 1) {
        queue.advanceTo(hour * virtualHourMs);
        const arrivals = events.slice(hour * hourlyCount, (hour + 1) * hourlyCount);
        queue.enqueue([...arrivals, ...arrivals]);
        queue.flush();
      }
      const outageDeliveryAttempts = port.attempts;
      if (outageDeliveryAttempts !== 0 || port.effects.length !== 0) {
        throw new LoadReplayRefusal('outage delivered an effect before recovery');
      }
      const recoveryAtMs = outageEquivalentHours * virtualHourMs;
      queue.advanceTo(recoveryAtMs);
      queue.setAvailable(true);
      queue.flush();
      const beforeReplay = port.attempts;
      queue.enqueue(events);
      queue.flush();
      const snapshot = queue.snapshot();
      const proof = verifyReplayEffects(events, port.effects, recoveryAtMs);
      if (snapshot.pending !== 0) {
        throw new LoadReplayRefusal('recovery left pending events');
      }
      rows.push({
        contract,
        capability: 'simulated',
        binding: 'RecordingReplayEffects',
        realBinding: 'FWD',
        baselinePerHour,
        loadMultiple,
        virtualOutageHours: outageEquivalentHours,
        offered: snapshot.offered,
        unique: snapshot.unique,
        duplicatesDropped: snapshot.duplicatesDropped,
        pending: snapshot.pending,
        outageDeliveryAttempts,
        replayDeliveryAttempts: port.attempts - beforeReplay,
        virtualNowMs: snapshot.virtualNowMs,
        proof,
        limits: { uniqueEvents: maxBacklogEvents, replayOffers: maxReplayOffers },
      });
      registry.record(drillId, 'green');
    } catch (error) {
      registry.record(drillId, 'blocked');
      throw error;
    }
  }
  return rows;
}

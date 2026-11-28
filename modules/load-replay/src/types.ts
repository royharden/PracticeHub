export const stressContracts = [
  'consent-ledger',
  'sla-engine',
  'entitlement-ledger',
  'mpi-merge-queues',
  'possible-match-search-p95',
] as const;
export type StressContract = (typeof stressContracts)[number];

export type BacklogContract = Exclude<StressContract, 'possible-match-search-p95'>;
export const backlogContracts: readonly BacklogContract[] = stressContracts.filter(
  (contract): contract is BacklogContract => contract !== 'possible-match-search-p95',
);

export const loadReplayCeiling = 'simulated' as const;

export interface ReplayEvent {
  readonly id: string;
  readonly contract: StressContract;
  readonly synthetic: true;
}

/** Synthetic envelopes only; these are not the four real ledger/queue contracts. */
export interface BacklogEvent extends ReplayEvent {
  readonly contract: BacklogContract;
  readonly sequence: number;
  readonly occurredAtMs: number;
  readonly payload: string;
}

export interface BacklogEffect extends BacklogEvent {
  readonly appliedAtMs: number;
}

export interface FlushProof {
  readonly applied: readonly string[];
  readonly duplicatesDropped: number;
  readonly lost: number;
  readonly synthetic: true;
}

export class LoadReplayRefusal extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'LoadReplayRefusal';
  }
}

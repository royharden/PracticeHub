import type { ConsentDecisionPortV2 } from '../ports.js';
import type {
  CanSendInputV2,
  ConsentDecisionV2,
  ConsentRowIdentity,
  ConsentStateSnapshot,
} from '../types.js';
import { Wp018CanSendDoubleV1 } from './wp018-cansend-double-v1.js';

function rowKey(scope: {
  readonly tenantId: string;
  readonly personRef: string;
  readonly channel?: string;
  readonly purpose: string;
}): string {
  return JSON.stringify([scope.tenantId, scope.personRef, scope.channel, scope.purpose]);
}

/**
 * v2 double: keeps its own consent rows (the "ledger") and decides on the row it reads at call
 * time, with the same rules as the v1 double. It reports the row it decided on.
 */
export class Wp018CanSendDoubleV2 implements ConsentDecisionPortV2 {
  public readonly contractVersion = 'wp018-cansend-port/v2' as const;
  public readonly doubleIdentity = 'wp018-cansend-double/v2' as const;
  private readonly rows = new Map<string, ConsentStateSnapshot>();
  private readonly rules = new Wp018CanSendDoubleV1();

  public setRow(row: ConsentStateSnapshot): void {
    this.rows.set(rowKey(row), structuredClone(row));
  }

  public deleteRow(scope: Parameters<typeof rowKey>[0]): void {
    this.rows.delete(rowKey(scope));
  }

  public async canSend(input: CanSendInputV2): Promise<ConsentDecisionV2> {
    if ('state' in input) {
      throw new Error('a v2 port is never given a consent snapshot');
    }
    const row = this.rows.get(rowKey(input)) ?? null;
    const decision = await this.rules.canSend({ ...input, state: row });
    return { ...decision, decidedOn: row === null ? null : identityOf(row) };
  }
}

export function identityOf(row: ConsentStateSnapshot): ConsentRowIdentity {
  if (row.channel === undefined) throw new Error('a communication row has a channel');
  return {
    tenantId: row.tenantId,
    personRef: row.personRef,
    channel: row.channel,
    purpose: row.purpose,
    scopeType: row.scopeType,
    scopeKey: row.scopeKey,
    lastEventId: row.lastEventId,
    quietHoursTz: row.quietHoursTz,
  };
}

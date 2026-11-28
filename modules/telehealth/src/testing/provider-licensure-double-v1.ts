/**
 * `provider-licensure-port/v1` synthetic double (assignment ruling 6). Named,
 * versioned, network-free, synthetic-only — never a production default and
 * never the credential source of truth. Replacement is owned by the
 * provider-roster/clinical owner through the same four-class corpus.
 *
 * It returns the roster's latest evidence for the exact tenant/provider/state
 * WITHOUT judging validity: expiry, future effect, service and prescribing
 * scope are the consumer's checks (location-licensure.ts), so the double can
 * hand back expired or not-yet-effective evidence and the gate must refuse it.
 */
import {
  PROVIDER_LICENSURE_PORT_V1,
  type ProviderLicensureEvidenceV1,
  type ProviderLicensurePortV1,
  type ProviderLicensureQuery,
} from '../ports.js';

export const PROVIDER_LICENSURE_DOUBLE_V1 = 'provider-licensure-double/v1' as const;

export type LicensureRosterEntry = Omit<ProviderLicensureEvidenceV1, 'queryHash'>;

/** Negative-probe modes: each corrupts exactly one echo/freshness property. */
export type LicensureDoubleMode =
  | 'normal'
  | 'wrong-tenant'
  | 'wrong-provider'
  | 'wrong-jurisdiction'
  | 'hash-mismatch'
  | 'observed-in-future'
  | 'stale'
  | 'unavailable';

export class ProviderLicensureDoubleV1 implements ProviderLicensurePortV1 {
  public readonly contractId = PROVIDER_LICENSURE_PORT_V1;
  public readonly doubleId = PROVIDER_LICENSURE_DOUBLE_V1;
  public readonly synthetic = true as const;
  public readonly network = 'none' as const;
  public readonly calls: ProviderLicensureQuery[] = [];
  private roster: readonly LicensureRosterEntry[];

  public constructor(
    roster: readonly LicensureRosterEntry[],
    private mode: LicensureDoubleMode = 'normal',
  ) {
    for (const entry of roster) {
      if (entry.synthetic !== true) throw new Error('LICENSURE_DOUBLE_SYNTHETIC_ONLY');
    }
    this.roster = roster;
  }

  public setMode(mode: LicensureDoubleMode): void {
    this.mode = mode;
  }

  /** Roster version change (credential-change trigger, TELE-001 AC11). */
  public replaceRoster(roster: readonly LicensureRosterEntry[]): void {
    this.roster = roster;
  }

  public resolveAsOf(
    query: ProviderLicensureQuery,
  ): Promise<ProviderLicensureEvidenceV1 | 'missing' | 'ambiguous'> {
    this.calls.push(query);
    if (this.mode === 'unavailable')
      return Promise.reject(new Error('LICENSURE_SOURCE_UNAVAILABLE'));
    const candidates = this.roster.filter(
      (entry) =>
        entry.tenantId === query.tenantId &&
        entry.providerId === query.providerId &&
        entry.jurisdiction === query.jurisdiction,
    );
    if (candidates.length === 0) return Promise.resolve('missing');
    const top = Math.max(...candidates.map((entry) => entry.sourceVersion));
    const latest = candidates.filter((entry) => entry.sourceVersion === top);
    if (latest.length > 1) return Promise.resolve('ambiguous');
    const entry = latest[0];
    if (entry === undefined) return Promise.resolve('missing');
    const echoed: ProviderLicensureEvidenceV1 = { ...entry, queryHash: query.queryHash };
    switch (this.mode) {
      case 'wrong-tenant':
        return Promise.resolve({ ...echoed, tenantId: 'riverbend-synthetic' });
      case 'wrong-provider':
        return Promise.resolve({ ...echoed, providerId: 'provider-other' });
      case 'wrong-jurisdiction':
        return Promise.resolve({ ...echoed, jurisdiction: 'ZZ' });
      case 'hash-mismatch':
        return Promise.resolve({ ...echoed, queryHash: '0'.repeat(64) });
      case 'observed-in-future':
        return Promise.resolve({ ...echoed, observedAt: '2099-01-01T00:00:00Z' });
      case 'stale':
        return Promise.resolve({ ...echoed, validThrough: '2000-01-01T00:00:00Z' });
      default:
        return Promise.resolve(echoed);
    }
  }
}

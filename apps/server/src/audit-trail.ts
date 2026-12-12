import type { Queryable } from '../../../modules/events/src/store.js';

/** One row of the administrator's audit page: who did what, when, and the outcome. */
export interface AuditTrailEntry {
  readonly auditId: string;
  /** Whole-second UTC instant, as the audit store holds it. */
  readonly when: string;
  /** The acting person's reference. */
  readonly who: string;
  /** The audited action, e.g. `capability-check` or `document-filed`. */
  readonly what: string;
  /** What the action was about: the capability or the document, when the row names one. */
  readonly about: string | null;
  /** The patient (subject) reference, when the row has one. */
  readonly patient: string | null;
  /** `allow`, `deny`, or `recorded` for rows that are a record rather than a decision. */
  readonly outcome: string;
}

/** Newest rows first; the page is a recent trail, not an export. */
export const auditTrailLimit = 500;

/**
 * Reads the tenant's audit rows on the caller's tenant transaction, so row-level security
 * decides what is visible. The caller has already verified the administrator session.
 * References only: the audit store holds no free text or raw values.
 */
export async function readAuditTrail(
  tx: Queryable,
  tenantId: string,
): Promise<readonly AuditTrailEntry[]> {
  const result = await tx.query(
    `SELECT audit_id, actor_ref, action, decision, subject_ref, detail,
            to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at_iso
       FROM audit_evidence.audit_event
      WHERE tenant_id = $1
      ORDER BY occurred_at DESC, chain_day DESC, chain_seq DESC
      LIMIT ${auditTrailLimit}`,
    [tenantId],
  );
  return result.rows.map((row) => {
    const detail = (row['detail'] ?? {}) as Record<string, unknown>;
    const about = detail['capability_id'] ?? detail['document-id'] ?? null;
    return {
      auditId: String(row['audit_id']),
      when: String(row['occurred_at_iso']),
      who: String(row['actor_ref']),
      what: String(row['action']),
      about: typeof about === 'string' ? about : null,
      patient: row['subject_ref'] === null ? null : String(row['subject_ref']),
      outcome: row['decision'] === null ? 'recorded' : String(row['decision']),
    };
  });
}

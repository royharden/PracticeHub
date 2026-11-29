/**
 * WP-048 real audit binding: `AuditPortV1` over the WP-020 hash-chained audit
 * store, written on the caller's transaction through `appendAuditRecord`
 * (WP-021). The caller's COMMIT lands the record with the visit mutation; a
 * ROLLBACK leaves nothing. `appendAuditRecord` validates before it writes, so a
 * record the store refuses throws here and the telehealth action fails with it:
 * an action that cannot be audited does not happen silently.
 *
 * The audit store accepts references only (lower-case ref grammar, whole-second
 * instants, short action ids). Telehealth records are mapped onto that grammar
 * without dropping anything that identifies the action:
 *
 * - `actorRef` is the acting person or caller, exactly as the workflow passed it;
 * - the visit is the subject, the patient and every evidence ref and rule
 *   version go into `detail`;
 * - a value outside the grammar (an upper-case error code, `NV@3`) is rewritten
 *   to its closest ref form; `payload_hash` keeps the telehealth record's own
 *   hash over the original values, so the rewrite is never the only witness.
 *   Two different originals can rewrite to the same ref (`reason:DECISION_STALE`,
 *   `reason:decision_stale`); only `payload_hash` (and `action_hash`) tells them apart.
 */
import { createHash } from 'node:crypto';

import type { AuditEmitInput, AuditReason } from '@practicehub/audit-evidence';
import { appendAuditRecord, type Queryable } from '@practicehub/events';

import type { AuditPortV1, TelehealthAuditRecord } from './ports.js';
import { TelehealthError } from './types.js';

const refPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Closest reference form of a value; values already in the grammar pass unchanged. */
export function toAuditRef(value: string): string {
  if (refPattern.test(value)) return value;
  const rewritten = value
    .toLowerCase()
    .replaceAll(/[^a-z0-9:._/-]/g, '_')
    .replace(/^[^a-z0-9]+/, '');
  // Nothing usable left (empty, or only separators): fall back to the value's hash.
  if (rewritten.length === 0) return `sha256:${sha256(value)}`;
  // Too long for the grammar: keep a readable head and bind the rest by hash.
  if (rewritten.length > 200) return `${rewritten.slice(0, 128)}/sha256:${sha256(value)}`;
  return rewritten;
}

/**
 * Audit action ids are short lower-case identifiers. A telehealth action built
 * from caller text (a refused override kind) may not be; it is rewritten and,
 * when rewritten, the original is bound by hash in `detail.action_hash`.
 */
export function toAuditAction(action: string): {
  readonly action: string;
  readonly exact: boolean;
} {
  if (idPattern.test(action)) return { action, exact: true };
  const rewritten = action
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, '-')
    .replace(/^-+/, '')
    .slice(0, 64);
  return {
    action: rewritten.length === 0 ? 'telehealth-action' : rewritten,
    exact: false,
  };
}

/** The store hashes whole-second UTC instants only. */
export function toAuditInstant(actionAt: string): string {
  const ms = Date.parse(actionAt);
  if (Number.isNaN(ms)) {
    throw new TelehealthError(
      'EVIDENCE_REJECTED',
      `audit actionAt must be an instant; got ${actionAt}`,
    );
  }
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** Overrides are administrative; every other telehealth action is part of the visit. */
const reasonFor = (action: string): AuditReason =>
  action.startsWith('override-') ? 'operations' : 'treatment';

export function toAuditEmitInput(record: TelehealthAuditRecord): AuditEmitInput {
  const { action, exact } = toAuditAction(record.action);
  const detail: Record<string, string> = {
    patient_ref: toAuditRef(record.patientId),
    payload_hash: record.payloadHash,
    evidence_count: String(record.evidenceRefs.length),
    rule_count: String(record.ruleVersions.length),
  };
  if (!exact) detail['action_hash'] = sha256(record.action);
  record.evidenceRefs.forEach((ref, index) => {
    detail[`evidence_${String(index + 1)}`] = toAuditRef(ref);
  });
  record.ruleVersions.forEach((version, index) => {
    detail[`rule_${String(index + 1)}`] = toAuditRef(version);
  });
  return {
    auditId: record.auditId,
    tenantId: record.tenantId,
    stream: 'access',
    action,
    actorRef: record.actorRef,
    occurredAt: toAuditInstant(record.actionAt),
    subjectRef: toAuditRef(`telehealth-visit:${record.visitId}`),
    decision: record.decision,
    reason: reasonFor(record.action),
    sourceRef: 'module:telehealth',
    correlationRef: toAuditRef(record.correlationRef),
    detail,
    synthetic: true,
  };
}

/** Real WP-020 audit binding; the caller's transaction commits it with the mutation. */
export class EventsTelehealthAuditPort implements AuditPortV1 {
  public readonly contractId = 'audit-port/v1' as const;

  public constructor(private readonly exec: Queryable) {}

  public async emit(record: TelehealthAuditRecord): Promise<{ readonly receiptRef: string }> {
    if (record.synthetic !== true) {
      throw new TelehealthError('EVIDENCE_REJECTED', 'telehealth audit records are synthetic only');
    }
    const stored = await appendAuditRecord(this.exec, toAuditEmitInput(record));
    return { receiptRef: `audit-entry:${stored.entryHash}` };
  }
}

import {
  validateAuditEmitInput,
  verifyAuditChain,
  type AuditRecord,
} from '@practicehub/audit-evidence';
import type { Queryable } from '@practicehub/events';
import { describe, expect, it } from 'vitest';

import {
  EventsTelehealthAuditPort,
  toAuditAction,
  toAuditEmitInput,
  toAuditInstant,
  toAuditRef,
} from './pg-audit-port.js';
import type { TelehealthAuditRecord } from './ports.js';
import {
  createTelehealthHarness,
  NORTHWIND,
  PATIENT,
  type TelehealthHarness,
} from './testing/recording-ports.js';
import { canonicalHash } from './types.js';

const actor = 'clinician-0001';

function auditRecord(overrides: Partial<TelehealthAuditRecord> = {}): TelehealthAuditRecord {
  const body = {
    auditId: 'audit-0001',
    tenantId: NORTHWIND,
    action: 'emergency-action-direct-911',
    actorRef: actor,
    patientId: PATIENT,
    visitId: 'visit-0001',
    decision: 'allow' as const,
    evidenceRefs: [actor],
    ruleVersions: ['NV@3'],
    actionAt: '2026-03-02T15:00:00Z',
    correlationRef: 'visit-0001',
    synthetic: true as const,
  };
  return { ...body, payloadHash: canonicalHash(body), ...overrides };
}

/**
 * Stands in for the audit store on one transaction: answers the chain-head
 * read from what was inserted so far and keeps every insert.
 */
class RecordingAuditStore implements Queryable {
  public readonly statements: string[] = [];
  public readonly inserted: AuditRecord[] = [];

  public query(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> {
    this.statements.push(text);
    if (/INSERT INTO audit_evidence\.audit_event/.test(text)) {
      const p = params;
      const detail = JSON.parse(String(p[19])) as Record<string, string>;
      const record: AuditRecord = {
        tenantId: String(p[0]),
        auditId: String(p[1]),
        stream: p[2] as AuditRecord['stream'],
        action: String(p[3]),
        actorRef: String(p[4]),
        occurredAt: String(p[5]),
        subjectRef: String(p[6]),
        decision: p[7] as 'allow' | 'deny',
        reason: p[8] as NonNullable<AuditRecord['reason']>,
        sourceRef: String(p[9]),
        correlationRef: String(p[10]),
        detail,
        chainDay: String(p[21]),
        chainSeq: Number(p[22]),
        prevHash: String(p[23]),
        entryHash: String(p[24]),
        synthetic: true,
      };
      this.inserted.push(record);
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    // Chain-head read: newest stored entry of that tenant-day, if any.
    const [tenantId, chainDay] = params.map(String);
    const head = this.inserted
      .filter((r) => r.tenantId === tenantId && r.chainDay === chainDay)
      .at(-1);
    return Promise.resolve({
      rows: head === undefined ? [] : [{ chain_seq: head.chainSeq, entry_hash: head.entryHash }],
      rowCount: head === undefined ? 0 : 1,
    });
  }
}

describe('telehealth audit record mapped onto the audit store grammar', () => {
  it('keeps actor, decision, visit, patient, evidence and rule versions, and passes store validation', () => {
    const record = auditRecord();
    const input = toAuditEmitInput(record);
    expect(() => validateAuditEmitInput(input)).not.toThrow();
    expect(input).toMatchObject({
      auditId: 'audit-0001',
      tenantId: NORTHWIND,
      stream: 'access',
      action: 'emergency-action-direct-911',
      actorRef: actor,
      occurredAt: '2026-03-02T15:00:00Z',
      subjectRef: 'telehealth-visit:visit-0001',
      decision: 'allow',
      reason: 'treatment',
      sourceRef: 'module:telehealth',
      correlationRef: 'visit-0001',
      synthetic: true,
    });
    expect(input.detail).toEqual({
      patient_ref: PATIENT,
      payload_hash: record.payloadHash,
      evidence_count: '1',
      rule_count: '1',
      evidence_1: actor,
      rule_1: 'nv_3',
    });
  });

  it('rewrites values outside the ref grammar instead of refusing the audit', () => {
    expect(toAuditRef('reason:state-emergency-only')).toBe('reason:state-emergency-only');
    expect(toAuditRef('reason:DECISION_STALE')).toBe('reason:decision_stale');
    expect(toAuditRef('NV@3')).toBe('nv_3');
    expect(toAuditRef('')).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(toAuditRef('***')).toMatch(/^sha256:[0-9a-f]{64}$/);
    const long = toAuditRef('x'.repeat(400));
    expect(long).toMatch(/^x{128}\/sha256:[0-9a-f]{64}$/);
    expect(long.length).toBeLessThanOrEqual(200);
    const input = toAuditEmitInput(
      auditRecord({
        action: 'standard-care-refused-diagnose',
        decision: 'deny',
        evidenceRefs: [actor, 'reason:DECISION_STALE'],
      }),
    );
    expect(() => validateAuditEmitInput(input)).not.toThrow();
    expect(input.detail?.['evidence_2']).toBe('reason:decision_stale');
  });

  it('a refused override built from caller text is still audited, with the original bound by hash', () => {
    expect(toAuditAction('override-refused-bypass-without-approval')).toEqual({
      action: 'override-refused-bypass-without-approval',
      exact: true,
    });
    const hostile = 'override-refused-DROP TABLE; let me in';
    const input = toAuditEmitInput(auditRecord({ action: hostile, decision: 'deny' }));
    expect(() => validateAuditEmitInput(input)).not.toThrow();
    expect(input.action).toBe('override-refused-drop-table--let-me-in');
    expect(input.detail?.['action_hash']).toMatch(/^[0-9a-f]{64}$/);
    expect(input.reason).toBe('operations');
    expect(toAuditAction('!!!').action).toBe('telehealth-action');
    expect(toAuditAction(`visit-${'a'.repeat(100)}`).action).toHaveLength(64);
  });

  it('truncates the instant to whole seconds and refuses one that cannot be parsed', () => {
    expect(toAuditInstant('2026-03-02T15:00:00.750Z')).toBe('2026-03-02T15:00:00Z');
    expect(toAuditInstant('2026-03-02T15:00:00Z')).toBe('2026-03-02T15:00:00Z');
    expect(() => toAuditInstant('not-a-date')).toThrow(/must be an instant/);
  });
});

describe('EventsTelehealthAuditPort over one transaction', () => {
  it('reads the chain head, inserts exactly one row per emit, and links the chain', async () => {
    const store = new RecordingAuditStore();
    const port = new EventsTelehealthAuditPort(store);
    const first = await port.emit(auditRecord());
    const second = await port.emit(
      auditRecord({
        auditId: 'audit-0002',
        action: 'emergency-action-refused-prescribe',
        decision: 'deny',
      }),
    );
    expect(store.inserted).toHaveLength(2);
    expect(store.statements.filter((s) => /INSERT INTO/.test(s))).toHaveLength(2);
    expect(store.inserted.map((r) => [r.chainSeq, r.action, r.decision, r.actorRef])).toEqual([
      [1, 'emergency-action-direct-911', 'allow', actor],
      [2, 'emergency-action-refused-prescribe', 'deny', actor],
    ]);
    expect(store.inserted[1]?.prevHash).toBe(store.inserted[0]?.entryHash);
    expect(verifyAuditChain(store.inserted).valid).toBe(true);
    expect(first.receiptRef).toBe(`audit-entry:${String(store.inserted[0]?.entryHash)}`);
    expect(second.receiptRef).not.toBe(first.receiptRef);
  });

  it('a record the store refuses throws before any statement is issued', async () => {
    const store = new RecordingAuditStore();
    const port = new EventsTelehealthAuditPort(store);
    // An actor outside the ref grammar is never rewritten: who acted must be exact.
    await expect(port.emit(auditRecord({ actorRef: 'Dr. Jane Example' }))).rejects.toThrow(
      /actorRef must be a reference/,
    );
    await expect(port.emit(auditRecord({ auditId: 'Audit 1' }))).rejects.toThrow(/auditId/);
    await expect(port.emit(auditRecord({ actionAt: 'not-a-date' }))).rejects.toThrow(
      /must be an instant/,
    );
    await expect(
      port.emit({ ...auditRecord(), synthetic: false as unknown as true }),
    ).rejects.toThrow(/synthetic only/);
    expect(store.inserted).toHaveLength(0);
    expect(store.statements.filter((s) => /INSERT INTO/.test(s))).toHaveLength(0);
  });
});

describe('the workflow audits through the real binding', () => {
  async function blockedVisit(h: TelehealthHarness): Promise<string> {
    const planned = await h.plan(1, 'NV');
    h.clock.advance(60_000);
    const held = await h.workflow.confirmVisitStartLocation(
      NORTHWIND,
      planned.visit.visitId,
      h.fact('IL'),
      PATIENT,
    );
    return held.visit.visitId;
  }

  it('every record the carve-out produces is accepted by the store mapping and names the invoker', async () => {
    const h = createTelehealthHarness();
    const visitId = await blockedVisit(h);
    const before = h.audit.records.length;
    await h.workflow.invokeEmergencyGuidance(NORTHWIND, visitId, {
      reasonCategory: 'patient-reported-emergency',
      reasonEvidenceRef: 'evidence-emergency-0001',
      actions: ['give-immediate-safety-guidance', 'direct-911'],
      actorRef: actor,
    });
    await h.workflow.recordEmergencyAction(NORTHWIND, visitId, 'direct-911', actor);
    await expect(
      h.workflow.recordEmergencyAction(NORTHWIND, visitId, 'prescribe', actor),
    ).rejects.toMatchObject({ code: 'EMERGENCY_ACTION_FORBIDDEN' });
    await expect(
      h.workflow.requestStandardCareAction(NORTHWIND, visitId, 'diagnose', actor),
    ).rejects.toMatchObject({ code: 'STANDARD_CARE_FORBIDDEN' });

    // Replay everything the visit audited (planning and the block included) into the binding.
    const store = new RecordingAuditStore();
    const port = new EventsTelehealthAuditPort(store);
    for (const record of h.audit.records) await port.emit(record);
    expect(store.inserted).toHaveLength(h.audit.records.length);
    expect(verifyAuditChain(store.inserted).valid).toBe(true);
    const carveOut = store.inserted.slice(before);
    expect(carveOut.map((r) => [r.action, r.decision, r.actorRef])).toEqual([
      ['visit-emergency-guidance-invoked', 'allow', actor],
      ['emergency-action-direct-911', 'allow', actor],
      ['emergency-action-refused-prescribe', 'deny', actor],
      ['standard-care-refused-diagnose', 'deny', actor],
    ]);
    for (const row of carveOut) {
      expect(row.subjectRef).toBe(`telehealth-visit:${visitId}`);
      expect(row.detail?.['patient_ref']).toBe(PATIENT);
    }
  });
});

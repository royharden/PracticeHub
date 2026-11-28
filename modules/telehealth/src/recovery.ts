/**
 * Durable state and restart recovery for the `telehealth` schema (migration
 * 0079). `PgTelehealthStore` is the transaction-bound binding of the
 * `TelehealthStore` port: the caller opens a tenant-bound transaction
 * (`tenantBindingSql`), every visit mutation runs under `SELECT ... FOR UPDATE`
 * plus a CAS on `row_version` inside a SAVEPOINT (a throwing mutation leaves no
 * partial row), and the deferred invariants in 0079 re-check authority at
 * COMMIT against trusted database time.
 *
 * Also here: the real WP-022 WorkItem and WP-021 outbox bindings used by the
 * DB suite, and `TelehealthRecovery`, which after a restart reconciles every
 * media intent that has no mapped receipt — by effect identity, never resend.
 */
import { randomBytes } from 'node:crypto';

import {
  appendEvents,
  loadWorkItem,
  openWorkItem,
  runOutboxCommit,
  type Queryable,
  type WorkItemOpen,
} from '@practicehub/events';
import { buildEventEnvelope, createUlidFactory } from '@practicehub/platform';
import type { RlsTableSpec } from '@practicehub/platform-core';

import type {
  EventPortV1,
  TelehealthEvent,
  TelehealthStore,
  TelehealthStoreTx,
  TelehealthWorkItemType,
  WorkItemOpenRequest,
  WorkItemPortV1,
  WorkItemReceipt,
} from './ports.js';
import {
  TelehealthError,
  type EmergencyGuidanceRecord,
  type MediaEventRecord,
  type MediaSessionRecord,
  type ModalityLeg,
  type ReconciliationRecord,
  type TelehealthVisit,
  type VisitDecision,
  type VisitTransition,
} from './types.js';
import type { VisitWorkflow } from './visit-workflow.js';

export const telehealthRlsSpecs: readonly RlsTableSpec[] = [
  'visit',
  'visit_decision',
  'visit_transition',
  'media_session',
  'media_event',
  'modality_leg',
  'emergency_guidance',
  'reconciliation',
].map((table) => ({ schema: 'telehealth', table, kind: 'tenant-scoped' as const }));

/** Whole-second UTC round trip, matching the package's canonical instant form. */
const iso = (column: string): string =>
  `CASE WHEN ${column} IS NULL THEN NULL ELSE to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END`;

type Row = Record<string, unknown>;
const str = (value: unknown): string => String(value);
const strOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const visitColumns = [
  'tenant_id',
  'visit_id',
  'patient_id',
  'appointment_id',
  'provider_id',
  'provider_state',
  'service_id',
  'prescribing_requested',
  'appointment_version',
  'scheduling_source_version',
  'location_reconfirmation_required',
  'state',
  'modality',
  'media_generation',
  'latest_decision_id',
  'latest_decision_hash',
  'disposition_ref',
  'leg_started_at',
  'leg_agreement_ref',
  'leg_approval_ref',
  'leg_contact_ref',
  'row_version',
  'synthetic',
] as const;

const visitSelect = visitColumns
  .map((column) => (column === 'leg_started_at' ? `${iso(column)} AS ${column}` : column))
  .join(', ');

function mapVisit(row: Row): TelehealthVisit {
  return {
    tenantId: str(row['tenant_id']),
    visitId: str(row['visit_id']),
    patientId: str(row['patient_id']),
    appointmentId: str(row['appointment_id']),
    providerId: str(row['provider_id']),
    providerState: strOrNull(row['provider_state']),
    serviceId: str(row['service_id']),
    prescribingRequested: row['prescribing_requested'] === true,
    appointmentVersion: Number(row['appointment_version']),
    schedulingSourceVersion: Number(row['scheduling_source_version']),
    locationReconfirmationRequired: row['location_reconfirmation_required'] === true,
    state: str(row['state']) as TelehealthVisit['state'],
    modality: str(row['modality']) as TelehealthVisit['modality'],
    mediaGeneration: Number(row['media_generation']),
    latestDecisionId: strOrNull(row['latest_decision_id']),
    latestDecisionHash: strOrNull(row['latest_decision_hash']),
    dispositionRef: strOrNull(row['disposition_ref']),
    legStartedAt: strOrNull(row['leg_started_at']),
    legAgreementRef: strOrNull(row['leg_agreement_ref']),
    legApprovalRef: strOrNull(row['leg_approval_ref']),
    legContactRef: strOrNull(row['leg_contact_ref']),
    version: Number(row['row_version']),
    synthetic: true,
  };
}

const visitParams = (visit: TelehealthVisit): unknown[] => [
  visit.tenantId,
  visit.visitId,
  visit.patientId,
  visit.appointmentId,
  visit.providerId,
  visit.providerState,
  visit.serviceId,
  visit.prescribingRequested,
  visit.appointmentVersion,
  visit.schedulingSourceVersion,
  visit.locationReconfirmationRequired,
  visit.state,
  visit.modality,
  visit.mediaGeneration,
  visit.latestDecisionId,
  visit.latestDecisionHash,
  visit.dispositionRef,
  visit.legStartedAt,
  visit.legAgreementRef,
  visit.legApprovalRef,
  visit.legContactRef,
  visit.version,
  visit.synthetic,
];

const placeholders = (count: number): string =>
  Array.from({ length: count }, (_u, i) => `$${i + 1}`).join(', ');

const decisionSelect = `tenant_id, decision_id, visit_id, trigger, outcome, reasons, provider_id, service_id,
  prescribing_requested, provider_state, patient_state, booking_state, policy_as_of_date::text AS policy_as_of_date,
  ${iso('action_at')} AS action_at, ${iso('valid_through')} AS valid_through, current_resolution, booking_resolution,
  combined_obligations, accepted_capture_ids, rejected_evidence, licensure, consent, policy_interpretation_refs,
  override_ref, input_hash, decision_hash, synthetic`;

function mapDecision(row: Row): VisitDecision {
  return {
    decisionId: str(row['decision_id']),
    tenantId: str(row['tenant_id']),
    visitId: str(row['visit_id']),
    trigger: str(row['trigger']) as VisitDecision['trigger'],
    outcome: str(row['outcome']) as VisitDecision['outcome'],
    reasons: row['reasons'] as VisitDecision['reasons'],
    providerId: str(row['provider_id']),
    serviceId: str(row['service_id']),
    prescribingRequested: row['prescribing_requested'] === true,
    providerState: strOrNull(row['provider_state']),
    patientState: strOrNull(row['patient_state']),
    bookingState: strOrNull(row['booking_state']),
    policyAsOfDate: str(row['policy_as_of_date']),
    actionAt: str(row['action_at']),
    currentResolution: row['current_resolution'] as VisitDecision['currentResolution'],
    bookingResolution: (row['booking_resolution'] ?? null) as VisitDecision['bookingResolution'],
    combinedObligations: row['combined_obligations'] as VisitDecision['combinedObligations'],
    acceptedCaptureIds: row['accepted_capture_ids'] as VisitDecision['acceptedCaptureIds'],
    rejectedEvidence: row['rejected_evidence'] as VisitDecision['rejectedEvidence'],
    licensure: (row['licensure'] ?? null) as VisitDecision['licensure'],
    consent: (row['consent'] ?? null) as VisitDecision['consent'],
    policyInterpretationRefs: row[
      'policy_interpretation_refs'
    ] as VisitDecision['policyInterpretationRefs'],
    overrideRef: strOrNull(row['override_ref']),
    validThrough: str(row['valid_through']),
    inputHash: str(row['input_hash']),
    decisionHash: str(row['decision_hash']),
    synthetic: true,
  };
}

const sessionSelect = `tenant_id, visit_id, generation, media_session_id, operation, idempotency_key, input_hash,
  authority_epoch, capability_version, adapter_contract_id, adapter_mode, state, provider_session_ref,
  provider_receipt_ref, ${iso('requested_at')} AS requested_at, synthetic`;

function mapSession(row: Row): MediaSessionRecord {
  return {
    tenantId: str(row['tenant_id']),
    visitId: str(row['visit_id']),
    generation: Number(row['generation']),
    mediaSessionId: str(row['media_session_id']),
    operation: str(row['operation']) as MediaSessionRecord['operation'],
    idempotencyKey: str(row['idempotency_key']),
    inputHash: str(row['input_hash']),
    authorityEpoch: Number(row['authority_epoch']),
    capabilityVersion: Number(row['capability_version']),
    adapterContractId: str(row['adapter_contract_id']),
    adapterMode: str(row['adapter_mode']) as MediaSessionRecord['adapterMode'],
    state: str(row['state']) as MediaSessionRecord['state'],
    providerSessionRef: strOrNull(row['provider_session_ref']),
    providerReceiptRef: strOrNull(row['provider_receipt_ref']),
    requestedAt: str(row['requested_at']),
    synthetic: true,
  };
}

/** Tenant-bound, transaction-scoped `TelehealthStore` over migration 0079. */
export class PgTelehealthStore implements TelehealthStore {
  public constructor(private readonly exec: Queryable) {}

  public async loadVisit(tenantId: string, visitId: string): Promise<TelehealthVisit | null> {
    const result = await this.exec.query(
      `SELECT ${visitSelect} FROM telehealth.visit WHERE tenant_id = $1 AND visit_id = $2`,
      [tenantId, visitId],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapVisit(row);
  }

  public async insertVisit(visit: TelehealthVisit): Promise<void> {
    await this.exec.query(
      `INSERT INTO telehealth.visit (${visitColumns.join(', ')}) VALUES (${placeholders(visitColumns.length)})`,
      visitParams(visit),
    );
  }

  public async mutateVisit(
    tenantId: string,
    visitId: string,
    expectedVersion: number,
    apply: (visit: TelehealthVisit, tx: TelehealthStoreTx) => Promise<TelehealthVisit>,
  ): Promise<TelehealthVisit> {
    await this.exec.query('SAVEPOINT telehealth_mutation');
    try {
      const locked = await this.exec.query(
        `SELECT ${visitSelect} FROM telehealth.visit WHERE tenant_id = $1 AND visit_id = $2 FOR UPDATE`,
        [tenantId, visitId],
      );
      const row = locked.rows[0];
      if (row === undefined)
        throw new TelehealthError('NOT_FOUND', `visit ${tenantId}/${visitId} not found`);
      const current = mapVisit(row);
      if (current.version !== expectedVersion) {
        throw new TelehealthError(
          'STALE_VERSION',
          `visit is at version ${current.version}, not ${expectedVersion}`,
        );
      }
      const next = await apply(current, this.tx());
      if (
        next.version !== expectedVersion + 1 ||
        next.tenantId !== tenantId ||
        next.visitId !== visitId
      ) {
        throw new TelehealthError(
          'STALE_VERSION',
          'a mutation must advance the version by exactly one',
        );
      }
      const updated = await this.exec.query(
        `UPDATE telehealth.visit SET appointment_id = $3, appointment_version = $4, scheduling_source_version = $5,
           provider_id = $6, provider_state = $7, location_reconfirmation_required = $8, state = $9, modality = $10,
           media_generation = $11, latest_decision_id = $12, latest_decision_hash = $13, disposition_ref = $14,
           leg_started_at = $15, leg_agreement_ref = $16, leg_approval_ref = $17, leg_contact_ref = $18,
           row_version = $19
         WHERE tenant_id = $1 AND visit_id = $2 AND row_version = $20`,
        [
          tenantId,
          visitId,
          next.appointmentId,
          next.appointmentVersion,
          next.schedulingSourceVersion,
          next.providerId,
          next.providerState,
          next.locationReconfirmationRequired,
          next.state,
          next.modality,
          next.mediaGeneration,
          next.latestDecisionId,
          next.latestDecisionHash,
          next.dispositionRef,
          next.legStartedAt,
          next.legAgreementRef,
          next.legApprovalRef,
          next.legContactRef,
          next.version,
          expectedVersion,
        ],
      );
      if (updated.rowCount !== 1)
        throw new TelehealthError('STALE_VERSION', 'concurrent visit mutation');
      await this.exec.query('RELEASE SAVEPOINT telehealth_mutation');
      return next;
    } catch (error) {
      await this.exec.query('ROLLBACK TO SAVEPOINT telehealth_mutation');
      await this.exec.query('RELEASE SAVEPOINT telehealth_mutation');
      throw error;
    }
  }

  public async loadDecision(tenantId: string, decisionId: string): Promise<VisitDecision | null> {
    const result = await this.exec.query(
      `SELECT ${decisionSelect} FROM telehealth.visit_decision WHERE tenant_id = $1 AND decision_id = $2`,
      [tenantId, decisionId],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapDecision(row);
  }

  public async listTransitions(
    tenantId: string,
    visitId: string,
  ): Promise<readonly VisitTransition[]> {
    const result = await this.exec.query(
      `SELECT tenant_id, visit_id, sequence, from_state, to_state, cause, actor_ref, decision_id, evidence_refs,
              ${iso('occurred_at')} AS occurred_at
         FROM telehealth.visit_transition WHERE tenant_id = $1 AND visit_id = $2 ORDER BY sequence`,
      [tenantId, visitId],
    );
    return result.rows.map((row) => ({
      tenantId: str(row['tenant_id']),
      visitId: str(row['visit_id']),
      sequence: Number(row['sequence']),
      fromState: strOrNull(row['from_state']) as VisitTransition['fromState'],
      toState: str(row['to_state']) as VisitTransition['toState'],
      cause: str(row['cause']),
      actorRef: str(row['actor_ref']),
      decisionId: strOrNull(row['decision_id']),
      evidenceRefs: row['evidence_refs'] as readonly string[],
      occurredAt: str(row['occurred_at']),
      synthetic: true,
    }));
  }

  public async listMediaSessions(
    tenantId: string,
    visitId: string,
  ): Promise<readonly MediaSessionRecord[]> {
    const result = await this.exec.query(
      `SELECT ${sessionSelect} FROM telehealth.media_session WHERE tenant_id = $1 AND visit_id = $2 ORDER BY generation`,
      [tenantId, visitId],
    );
    return result.rows.map(mapSession);
  }

  public async listMediaEvents(
    tenantId: string,
    visitId: string,
  ): Promise<readonly MediaEventRecord[]> {
    const result = await this.exec.query(
      `SELECT tenant_id, provider_event_id, visit_id, generation, media_session_id, kind, provider_event_version,
              ${iso('occurred_at')} AS occurred_at, ${iso('recorded_at')} AS recorded_at, receipt_ref, payload_hash,
              late, advanced
         FROM telehealth.media_event WHERE tenant_id = $1 AND visit_id = $2 ORDER BY provider_event_id`,
      [tenantId, visitId],
    );
    return result.rows.map((row) => ({
      tenantId: str(row['tenant_id']),
      providerEventId: str(row['provider_event_id']),
      visitId: str(row['visit_id']),
      generation: Number(row['generation']),
      mediaSessionId: str(row['media_session_id']),
      kind: str(row['kind']) as MediaEventRecord['kind'],
      providerEventVersion: Number(row['provider_event_version']),
      occurredAt: str(row['occurred_at']),
      recordedAt: str(row['recorded_at']),
      receiptRef: str(row['receipt_ref']),
      payloadHash: str(row['payload_hash']),
      late: row['late'] === true,
      advanced: row['advanced'] === true,
      synthetic: true,
    }));
  }

  public async listModalityLegs(
    tenantId: string,
    visitId: string,
  ): Promise<readonly ModalityLeg[]> {
    const result = await this.exec.query(
      `SELECT tenant_id, visit_id, leg_id, modality, media_generation, ${iso('started_at')} AS started_at,
              ${iso('ended_at')} AS ended_at, patient_agreement_ref, clinician_approval_ref, verified_contact_ref, end_reason
         FROM telehealth.modality_leg WHERE tenant_id = $1 AND visit_id = $2 ORDER BY started_at, leg_id`,
      [tenantId, visitId],
    );
    return result.rows.map((row) => ({
      tenantId: str(row['tenant_id']),
      visitId: str(row['visit_id']),
      legId: str(row['leg_id']),
      modality: str(row['modality']) as ModalityLeg['modality'],
      mediaGeneration: row['media_generation'] === null ? null : Number(row['media_generation']),
      startedAt: str(row['started_at']),
      endedAt: str(row['ended_at']),
      patientAgreementRef: str(row['patient_agreement_ref']),
      clinicianApprovalRef: strOrNull(row['clinician_approval_ref']),
      verifiedContactRef: strOrNull(row['verified_contact_ref']),
      endReason: str(row['end_reason']),
      synthetic: true,
    }));
  }

  public async listEmergencyGuidance(
    tenantId: string,
  ): Promise<readonly EmergencyGuidanceRecord[]> {
    const result = await this.exec.query(
      `SELECT tenant_id, visit_id, guidance_id, provider_id, patient_id, service_id, blocked_decision_id, reason_category,
              reason_evidence_ref, actions, actor_ref, ${iso('started_at')} AS started_at, safety_work_item_ref,
              compliance_work_item_ref, repeated_use_flagged
         FROM telehealth.emergency_guidance WHERE tenant_id = $1 ORDER BY started_at, guidance_id`,
      [tenantId],
    );
    return result.rows.map((row) => ({
      tenantId: str(row['tenant_id']),
      visitId: str(row['visit_id']),
      guidanceId: str(row['guidance_id']),
      providerId: str(row['provider_id']),
      patientId: str(row['patient_id']),
      serviceId: str(row['service_id']),
      blockedDecisionId: str(row['blocked_decision_id']),
      reasonCategory: str(row['reason_category']) as EmergencyGuidanceRecord['reasonCategory'],
      reasonEvidenceRef: str(row['reason_evidence_ref']),
      actions: row['actions'] as EmergencyGuidanceRecord['actions'],
      actorRef: str(row['actor_ref']),
      startedAt: str(row['started_at']),
      safetyWorkItemRef: str(row['safety_work_item_ref']),
      complianceWorkItemRef: str(row['compliance_work_item_ref']),
      repeatedUseFlagged: row['repeated_use_flagged'] === true,
      synthetic: true,
    }));
  }

  public async listReconciliations(
    tenantId: string,
    visitId: string,
  ): Promise<readonly ReconciliationRecord[]> {
    const result = await this.exec.query(
      `SELECT tenant_id, visit_id, effect_identity, kind, state, attempts, receipt_ref
         FROM telehealth.reconciliation WHERE tenant_id = $1 AND visit_id = $2 ORDER BY effect_identity`,
      [tenantId, visitId],
    );
    return result.rows.map((row) => ({
      tenantId: str(row['tenant_id']),
      visitId: str(row['visit_id']),
      effectIdentity: str(row['effect_identity']),
      kind: str(row['kind']) as ReconciliationRecord['kind'],
      state: str(row['state']) as ReconciliationRecord['state'],
      attempts: Number(row['attempts']),
      receiptRef: strOrNull(row['receipt_ref']),
      synthetic: true,
    }));
  }

  public async listPendingMediaReconciliation(tenantId: string): Promise<readonly string[]> {
    const result = await this.exec.query(
      `SELECT DISTINCT visit_id FROM telehealth.media_session
        WHERE tenant_id = $1 AND state IN ('intent-recorded', 'reconciliation-required') ORDER BY visit_id`,
      [tenantId],
    );
    return result.rows.map((row) => str(row['visit_id']));
  }

  public appendMediaEvidence(event: MediaEventRecord): Promise<'inserted' | 'duplicate'> {
    return this.insertMediaEvent(event);
  }

  private async insertMediaEvent(event: MediaEventRecord): Promise<'inserted' | 'duplicate'> {
    const inserted = await this.exec.query(
      `INSERT INTO telehealth.media_event (tenant_id, provider_event_id, visit_id, generation, media_session_id, kind,
         provider_event_version, occurred_at, recorded_at, receipt_ref, payload_hash, late, advanced, synthetic)
       VALUES (${placeholders(14)})
       ON CONFLICT (tenant_id, provider_event_id) DO NOTHING
       RETURNING provider_event_id`,
      [
        event.tenantId,
        event.providerEventId,
        event.visitId,
        event.generation,
        event.mediaSessionId,
        event.kind,
        event.providerEventVersion,
        event.occurredAt,
        event.recordedAt,
        event.receiptRef,
        event.payloadHash,
        event.late,
        event.advanced,
        event.synthetic,
      ],
    );
    if (inserted.rows.length === 1) return 'inserted';
    const prior = await this.exec.query(
      `SELECT payload_hash FROM telehealth.media_event WHERE tenant_id = $1 AND provider_event_id = $2`,
      [event.tenantId, event.providerEventId],
    );
    if (prior.rows[0]?.['payload_hash'] !== event.payloadHash) {
      throw new TelehealthError(
        'RECEIPT_MISMATCH',
        `provider event ${event.providerEventId} replayed with a changed payload`,
      );
    }
    return 'duplicate';
  }

  private tx(): TelehealthStoreTx {
    const exec = this.exec;
    return {
      appendDecision: async (d) => {
        await exec.query(
          `INSERT INTO telehealth.visit_decision (tenant_id, decision_id, visit_id, trigger, outcome, reasons, provider_id,
             service_id, prescribing_requested, provider_state, patient_state, booking_state, policy_as_of_date, action_at,
             valid_through, current_resolution, booking_resolution, combined_obligations, accepted_capture_ids,
             rejected_evidence, licensure, consent, policy_interpretation_refs, override_ref, input_hash, decision_hash,
             synthetic)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13::date, $14, $15, $16::jsonb, $17::jsonb,
             $18::jsonb, $19::jsonb, $20::jsonb, $21::jsonb, $22::jsonb, $23::jsonb, $24, $25, $26, $27)`,
          [
            d.tenantId,
            d.decisionId,
            d.visitId,
            d.trigger,
            d.outcome,
            JSON.stringify(d.reasons),
            d.providerId,
            d.serviceId,
            d.prescribingRequested,
            d.providerState,
            d.patientState,
            d.bookingState,
            d.policyAsOfDate,
            d.actionAt,
            d.validThrough,
            JSON.stringify(d.currentResolution),
            d.bookingResolution === null ? null : JSON.stringify(d.bookingResolution),
            JSON.stringify(d.combinedObligations),
            JSON.stringify(d.acceptedCaptureIds),
            JSON.stringify(d.rejectedEvidence),
            d.licensure === null ? null : JSON.stringify(d.licensure),
            d.consent === null ? null : JSON.stringify(d.consent),
            JSON.stringify(d.policyInterpretationRefs),
            d.overrideRef,
            d.inputHash,
            d.decisionHash,
            d.synthetic,
          ],
        );
      },
      appendTransition: async (t) => {
        await exec.query(
          `INSERT INTO telehealth.visit_transition (tenant_id, visit_id, sequence, from_state, to_state, cause, actor_ref,
             decision_id, evidence_refs, occurred_at, synthetic)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
          [
            t.tenantId,
            t.visitId,
            t.sequence,
            t.fromState,
            t.toState,
            t.cause,
            t.actorRef,
            t.decisionId,
            JSON.stringify(t.evidenceRefs),
            t.occurredAt,
            t.synthetic,
          ],
        );
      },
      recordMediaIntent: async (s) => {
        try {
          const inserted = await exec.query(
            `INSERT INTO telehealth.media_session (tenant_id, visit_id, generation, media_session_id, operation,
               idempotency_key, input_hash, authority_epoch, capability_version, adapter_contract_id, adapter_mode, state,
               provider_session_ref, provider_receipt_ref, requested_at, synthetic)
             VALUES (${placeholders(16)})
             ON CONFLICT (tenant_id, visit_id, generation) DO NOTHING RETURNING generation`,
            [
              s.tenantId,
              s.visitId,
              s.generation,
              s.mediaSessionId,
              s.operation,
              s.idempotencyKey,
              s.inputHash,
              s.authorityEpoch,
              s.capabilityVersion,
              s.adapterContractId,
              s.adapterMode,
              s.state,
              s.providerSessionRef,
              s.providerReceiptRef,
              s.requestedAt,
              s.synthetic,
            ],
          );
          if (inserted.rows.length === 1) return 'inserted';
        } catch (error) {
          if ((error as { code?: string }).code === '23505') {
            throw new TelehealthError(
              'IDEMPOTENCY_CONFLICT',
              'idempotency key already bound to another generation',
            );
          }
          throw error;
        }
        const prior = await exec.query(
          `SELECT idempotency_key, input_hash FROM telehealth.media_session
            WHERE tenant_id = $1 AND visit_id = $2 AND generation = $3`,
          [s.tenantId, s.visitId, s.generation],
        );
        const row = prior.rows[0];
        if (row?.['idempotency_key'] === s.idempotencyKey && row['input_hash'] === s.inputHash)
          return 'replayed';
        throw new TelehealthError(
          'IDEMPOTENCY_CONFLICT',
          `media generation ${s.generation} exists with a different intent`,
        );
      },
      updateMediaSessionState: async (tenantId, visitId, generation, next) => {
        const updated = await exec.query(
          `UPDATE telehealth.media_session SET state = $4, provider_session_ref = $5, provider_receipt_ref = $6
            WHERE tenant_id = $1 AND visit_id = $2 AND generation = $3`,
          [
            tenantId,
            visitId,
            generation,
            next.state,
            next.providerSessionRef,
            next.providerReceiptRef,
          ],
        );
        if (updated.rowCount !== 1)
          throw new TelehealthError('NOT_FOUND', `media generation ${generation} missing`);
      },
      appendMediaEvent: (event) => this.insertMediaEvent(event),
      appendModalityLeg: async (leg) => {
        await exec.query(
          `INSERT INTO telehealth.modality_leg (tenant_id, visit_id, leg_id, modality, media_generation, started_at,
             ended_at, patient_agreement_ref, clinician_approval_ref, verified_contact_ref, end_reason, synthetic)
           VALUES (${placeholders(12)})`,
          [
            leg.tenantId,
            leg.visitId,
            leg.legId,
            leg.modality,
            leg.mediaGeneration,
            leg.startedAt,
            leg.endedAt,
            leg.patientAgreementRef,
            leg.clinicianApprovalRef,
            leg.verifiedContactRef,
            leg.endReason,
            leg.synthetic,
          ],
        );
      },
      appendEmergencyGuidance: async (g) => {
        await exec.query(
          `INSERT INTO telehealth.emergency_guidance (tenant_id, guidance_id, visit_id, provider_id, patient_id, service_id,
             blocked_decision_id, reason_category, reason_evidence_ref, actions, actor_ref, started_at,
             safety_work_item_ref, compliance_work_item_ref, repeated_use_flagged, synthetic)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16)`,
          [
            g.tenantId,
            g.guidanceId,
            g.visitId,
            g.providerId,
            g.patientId,
            g.serviceId,
            g.blockedDecisionId,
            g.reasonCategory,
            g.reasonEvidenceRef,
            JSON.stringify(g.actions),
            g.actorRef,
            g.startedAt,
            g.safetyWorkItemRef,
            g.complianceWorkItemRef,
            g.repeatedUseFlagged,
            g.synthetic,
          ],
        );
      },
      upsertReconciliation: async (r) => {
        await exec.query(
          `INSERT INTO telehealth.reconciliation (tenant_id, visit_id, effect_identity, kind, state, attempts, receipt_ref,
             synthetic)
           VALUES (${placeholders(8)})
           ON CONFLICT (tenant_id, effect_identity)
           DO UPDATE SET state = EXCLUDED.state, attempts = EXCLUDED.attempts, receipt_ref = EXCLUDED.receipt_ref`,
          [
            r.tenantId,
            r.visitId,
            r.effectIdentity,
            r.kind,
            r.state,
            r.attempts,
            r.receiptRef,
            r.synthetic,
          ],
        );
      },
    };
  }
}

// --- Real WP-022 / WP-021 bindings (DB/final acceptance) ---------------------------------

const workItemOrigin = (type: TelehealthWorkItemType): WorkItemOpen['origin'] =>
  type === 'carve-out-compliance-review' ||
  type === 'repeated-carve-out-review' ||
  type === 'override-compliance-review' ||
  type === 'policy-manual-review'
    ? 'authority-review'
    : 'admin';

/** Real WP-022 binding: open + explicit assignment in the caller's transaction. */
export class EventsTelehealthWorkItemPort implements WorkItemPortV1 {
  public readonly contractId = 'workitem-port/v1' as const;

  public constructor(private readonly exec: Queryable) {}

  public async open(request: WorkItemOpenRequest): Promise<WorkItemReceipt> {
    const existing = await loadWorkItem(this.exec, request.workItemId);
    if (existing !== null) {
      return {
        tenantId: request.tenantId,
        workItemId: request.workItemId,
        idempotencyKey: request.idempotencyKey,
        status: 'already-applied',
        workItemRef: request.workItemId,
        version: existing.lastEventSeq,
      };
    }
    const open: WorkItemOpen = {
      workItemId: request.workItemId,
      origin: workItemOrigin(request.type),
      subjectRef: request.subjectRef,
      purpose: `telehealth:${request.type}`,
      risk: request.risk,
      serviceTier: 'telehealth',
      slaPolicyId: null,
      policyVersion: null,
      responseDueAt: request.responseDueAt,
      poolId: null,
      openedAt: request.occurredAt,
    };
    const queued = await openWorkItem(this.exec, {
      tenantId: request.tenantId,
      open,
      actorRef: 'system:telehealth',
    });
    const assigned = await appendEvents(this.exec, request.tenantId, request.workItemId, [
      {
        workItemId: request.workItemId,
        eventSeq: queued.lastEventSeq + 1,
        eventType: 'assigned',
        occurredAt: request.occurredAt,
        actorRef: 'system:telehealth',
        toOwnerRef: request.ownerRef,
        reason: 'assignment',
      },
    ]);
    if (assigned.ownerRef !== request.ownerRef) throw new Error('WORKITEM_OWNER_NOT_ASSIGNED');
    return {
      tenantId: request.tenantId,
      workItemId: request.workItemId,
      idempotencyKey: request.idempotencyKey,
      status: 'accepted',
      workItemRef: assigned.workItemId,
      version: assigned.lastEventSeq,
    };
  }
}

/** Real WP-021 outbox binding; the caller's transaction commits it with the mutation. */
export class OutboxTelehealthEventPort implements EventPortV1 {
  public readonly contractId = 'event-port/v1' as const;
  private readonly nextEventId = createUlidFactory({
    now: () => Date.now(),
    randomBytes: (length) => new Uint8Array(randomBytes(length)),
  });

  public constructor(private readonly exec: Queryable) {}

  public async enqueue(event: TelehealthEvent): Promise<void> {
    const envelope = buildEventEnvelope({
      eventId: this.nextEventId(),
      tenantId: event.tenantId,
      type: event.type,
      aggregate: { type: 'telehealth-visit', id: event.visitId, version: event.aggregateVersion },
      occurredAt: event.occurredAt,
      recordedAt: event.recordedAt,
      source: { module: 'telehealth' },
      correlationId: event.visitId,
      idempotencyKey: event.idempotencyKey,
      dataClassification: 'none',
      retentionClass: 'clinical-operations',
      payload: event.payload,
      synthetic: true,
    });
    await runOutboxCommit(this.exec, { envelope });
  }
}

// --- Restart recovery (protective) ----------------------------------------------------------

/**
 * After a restart: every visit with a media intent that has no mapped receipt
 * is reconciled by effect identity through the protective workflow. It never
 * resends and never enters care — care resumes only on the gated path.
 */
export class TelehealthRecovery {
  public constructor(
    private readonly store: TelehealthStore,
    private readonly workflow: VisitWorkflow,
  ) {}

  public async recoverAfterRestart(
    tenantId: string,
    actorRef: string,
  ): Promise<
    readonly {
      readonly visitId: string;
      readonly results: Awaited<ReturnType<VisitWorkflow['reconcileMedia']>>;
    }[]
  > {
    const visitIds = await this.store.listPendingMediaReconciliation(tenantId);
    const out: {
      visitId: string;
      results: Awaited<ReturnType<VisitWorkflow['reconcileMedia']>>;
    }[] = [];
    for (const visitId of visitIds) {
      out.push({
        visitId,
        results: await this.workflow.reconcileMedia(tenantId, visitId, actorRef),
      });
    }
    return out;
  }
}

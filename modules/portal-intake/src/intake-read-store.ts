import type { Queryable } from '@practicehub/events';

import { IntakeError, type CollectionConsentEvent } from './intake-types.js';

/** Only columns actually persisted by WP042; this is not a reconstructed IntakeRecord. */
export interface PersistedIntakeSubmission {
  readonly tenantId: string;
  readonly intakeRef: string;
  readonly prospectRef: string;
  readonly governedPersonRef: string | null;
  readonly definitionId: string;
  readonly definitionVersion: string;
  readonly status: 'submitted' | 'urgent-review' | 'abandoned';
  readonly workItemRef: string | null;
  readonly responseDueAt: string | null;
  readonly submittedAt: string;
  readonly lastEventId: string;
  readonly synthetic: boolean;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new IntakeError('persisted intake requires nonempty text');
  }
  return value;
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function timestamp(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().replace('.000Z', 'Z');
  }
  if (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  ) {
    return value;
  }
  throw new IntakeError('persisted intake requires a UTC timestamp');
}

/** Read using the caller's restricted, tenant-bound transaction. No transaction or RLS setup here. */
export class PracticeHubIntakeReadStore {
  public constructor(
    private readonly exec: Queryable,
    private readonly tenantId: string,
  ) {
    text(tenantId);
  }

  private checkScope(row: Record<string, unknown>, intakeRef: string): void {
    if (row['tenant_id'] !== this.tenantId || row['intake_ref'] !== intakeRef) {
      throw new IntakeError('persisted intake scope does not match requested tenant and intake');
    }
    if (typeof row['synthetic'] !== 'boolean') {
      throw new IntakeError('persisted intake requires its stored synthetic marker');
    }
  }

  public async loadSubmission(intakeRef: string): Promise<PersistedIntakeSubmission | null> {
    text(intakeRef);
    const result = await this.exec.query(
      `SELECT tenant_id,intake_ref,prospect_ref,governed_person_ref,definition_id,
              definition_version,status,work_item_ref,response_due_at,submitted_at,
              last_event_id,synthetic
         FROM portal_intake.intake_submission WHERE tenant_id=$1 AND intake_ref=$2`,
      [this.tenantId, intakeRef],
    );
    if (result.rows.length === 0) return null;
    if (result.rows.length !== 1)
      throw new IntakeError('persisted intake submission is not unique');
    const row = result.rows[0] as Record<string, unknown>;
    this.checkScope(row, intakeRef);
    const status = row['status'];
    if (status !== 'submitted' && status !== 'urgent-review' && status !== 'abandoned') {
      throw new IntakeError('persisted intake submission has unknown status');
    }
    const workItemRef = nullableText(row['work_item_ref']);
    const responseDueAt =
      row['response_due_at'] === null ? null : timestamp(row['response_due_at']);
    if (status !== 'abandoned' && (workItemRef === null || responseDueAt === null)) {
      throw new IntakeError('persisted intake submission lacks its owned task receipt');
    }
    return {
      tenantId: this.tenantId,
      intakeRef,
      prospectRef: text(row['prospect_ref']),
      governedPersonRef: nullableText(row['governed_person_ref']),
      definitionId: text(row['definition_id']),
      definitionVersion: text(row['definition_version']),
      status,
      workItemRef,
      responseDueAt,
      submittedAt: timestamp(row['submitted_at']),
      lastEventId: text(row['last_event_id']),
      synthetic: row['synthetic'] as boolean,
    };
  }

  /** Quiz-collection evidence, including exact source links; not treatment or marketing authority. */
  public async loadCollectionConsentLog(
    intakeRef: string,
  ): Promise<readonly CollectionConsentEvent[]> {
    text(intakeRef);
    const result = await this.exec.query(
      `SELECT tenant_id,event_id,intake_ref,prospect_ref,event_type,purpose,quiz_version,
              notice_version,embedding_origin,evidence_ref,evidence_hash,governed_person_ref,
              source_event_id,occurred_at,synthetic
         FROM portal_intake.intake_event
        WHERE tenant_id=$1 AND intake_ref=$2
          AND event_type IN ('collection-consent-granted','collection-consent-declined','subject-linked')
        ORDER BY occurred_at,event_id`,
      [this.tenantId, intakeRef],
    );
    return result.rows.map((row): CollectionConsentEvent => {
      this.checkScope(row, intakeRef);
      const eventType = row['event_type'];
      if (
        (eventType !== 'collection-consent-granted' &&
          eventType !== 'collection-consent-declined' &&
          eventType !== 'subject-linked') ||
        row['purpose'] !== 'quiz-collection' ||
        row['synthetic'] !== true ||
        typeof row['evidence_hash'] !== 'string' ||
        !/^[0-9a-f]{64}$/.test(row['evidence_hash'])
      ) {
        throw new IntakeError('persisted collection consent has invalid evidence shape');
      }
      const subjectLinked = eventType === 'subject-linked';
      if (
        !subjectLinked &&
        (row['source_event_id'] !== null || row['governed_person_ref'] !== null)
      ) {
        throw new IntakeError('persisted collection consent has unexpected subject link');
      }
      return {
        eventId: text(row['event_id']),
        tenantId: this.tenantId,
        intakeRef,
        prospectRef: text(row['prospect_ref']),
        // The existing DB subject-link trigger requires an exact granted source event.
        decision: eventType === 'collection-consent-declined' ? 'declined' : 'granted',
        purpose: 'quiz-collection',
        quizVersion: text(row['quiz_version']),
        noticeVersion: text(row['notice_version']),
        embeddingOrigin: text(row['embedding_origin']),
        evidenceRef: text(row['evidence_ref']),
        evidenceHash: row['evidence_hash'],
        occurredAt: timestamp(row['occurred_at']),
        ...(subjectLinked
          ? {
              governedPersonRef: text(row['governed_person_ref']),
              sourceEventId: text(row['source_event_id']),
            }
          : {}),
        synthetic: true,
      };
    });
  }
}

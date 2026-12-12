import type { AthenaAttestation, NoteState } from './clinical-contracts.double.js';
import type { EncounterNote, NoteEvent } from './note-lifecycle.js';

/** The tenant transaction's executor; row-level security scopes every statement to one tenant. */
export interface VisitSql {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

export interface Visit {
  readonly tenantId: string;
  readonly visitId: string;
  readonly personId: string;
  readonly assignedClinicianRef: string;
  /** The booked appointment this visit was opened from, or null for a walk-in. */
  readonly appointmentId: string | null;
  readonly openedAt: string;
}

export class VisitStoreError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'VisitStoreError';
  }
}

function instant(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value)))
    .toISOString()
    .replace('.000Z', 'Z');
}

function visitFromRow(row: Record<string, unknown>): Visit {
  return {
    tenantId: String(row['tenant_id']),
    visitId: String(row['visit_id']),
    personId: String(row['person_id']),
    assignedClinicianRef: String(row['assigned_clinician_ref']),
    appointmentId: row['appointment_id'] == null ? null : String(row['appointment_id']),
    openedAt: instant(row['opened_at']),
  };
}

const visitColumns =
  'tenant_id, visit_id, person_id, assigned_clinician_ref, appointment_id, opened_at';

/**
 * False when the appointment already has a visit: a second opener waits for the first to commit,
 * inserts nothing, and reads the first one's visit instead of failing on the unique index.
 */
export async function insertVisit(exec: VisitSql, visit: Visit): Promise<boolean> {
  const result = await exec.query(
    `INSERT INTO encounters.visit (${visitColumns}, synthetic) VALUES ($1,$2,$3,$4,$5,$6,true)
     ON CONFLICT (tenant_id, appointment_id) WHERE appointment_id IS NOT NULL DO NOTHING`,
    [
      visit.tenantId,
      visit.visitId,
      visit.personId,
      visit.assignedClinicianRef,
      visit.appointmentId,
      visit.openedAt,
    ],
  );
  return result.rowCount !== 0;
}

/** A visit with the state of its note (not of any addendum); null until a note is saved. */
export interface VisitSummary extends Visit {
  readonly noteState: NoteState | null;
}

export async function listVisits(
  exec: VisitSql,
  tenantId: string,
): Promise<readonly VisitSummary[]> {
  const result = await exec.query(
    `SELECT ${visitColumns},
            (SELECT n.state FROM encounters.visit_note n
              WHERE n.tenant_id = v.tenant_id AND n.visit_id = v.visit_id
                AND n.amendment_reason IS NULL) AS note_state
       FROM encounters.visit v WHERE tenant_id = $1
      ORDER BY opened_at DESC, visit_id LIMIT 50`,
    [tenantId],
  );
  return result.rows.map((row) => ({
    ...visitFromRow(row),
    noteState: (row['note_state'] ?? null) as NoteState | null,
  }));
}

/** With `lock`, holds the visit row until the transaction ends so two writers cannot interleave. */
export async function loadVisit(
  exec: VisitSql,
  tenantId: string,
  visitId: string,
  lock = false,
): Promise<Visit | null> {
  const result = await exec.query(
    `SELECT ${visitColumns} FROM encounters.visit WHERE tenant_id = $1 AND visit_id = $2${
      lock ? ' FOR UPDATE' : ''
    }`,
    [tenantId, visitId],
  );
  const row = result.rows[0];
  return row ? visitFromRow(row) : null;
}

export async function loadVisitByAppointment(
  exec: VisitSql,
  tenantId: string,
  appointmentId: string,
): Promise<Visit | null> {
  const result = await exec.query(
    `SELECT ${visitColumns} FROM encounters.visit WHERE tenant_id = $1 AND appointment_id = $2`,
    [tenantId, appointmentId],
  );
  const row = result.rows[0];
  return row ? visitFromRow(row) : null;
}

/** Where a booked appointment stands once its visit exists: the schedule shows this. */
export type VisitStage = 'checked-in' | 'seen';

/** Opening the visit checks the patient in; signing the note means the patient was seen. */
export function visitStage(noteState: NoteState | null): VisitStage {
  return noteState === 'signed-in-authority' ? 'seen' : 'checked-in';
}

/** Stage per appointment, for the appointments that have a visit. Others are still only booked. */
export async function visitStagesByAppointment(
  exec: VisitSql,
  tenantId: string,
  appointmentIds: readonly string[],
): Promise<ReadonlyMap<string, VisitStage>> {
  const result = await exec.query(
    `SELECT v.appointment_id,
            (SELECT n.state FROM encounters.visit_note n
              WHERE n.tenant_id = v.tenant_id AND n.visit_id = v.visit_id
                AND n.amendment_reason IS NULL) AS note_state
       FROM encounters.visit v
      WHERE v.tenant_id = $1 AND v.appointment_id = ANY($2::text[])`,
    [tenantId, appointmentIds],
  );
  return new Map(
    result.rows.map((row) => [
      String(row['appointment_id']),
      visitStage((row['note_state'] ?? null) as NoteState | null),
    ]),
  );
}

/** Every note of the visit, oldest first: the note, then its addenda. */
export async function loadNotes(exec: VisitSql, visit: Visit): Promise<readonly EncounterNote[]> {
  const result = await exec.query(
    `SELECT note_id, state, version, signed_base_version, soap_subjective, soap_objective,
            soap_assessment, soap_plan, author_ref, amendment_reason, attestation, events
       FROM encounters.visit_note WHERE tenant_id = $1 AND visit_id = $2
      ORDER BY version, note_id`,
    [visit.tenantId, visit.visitId],
  );
  return result.rows.map((row) => ({
    scope: {
      tenantId: visit.tenantId,
      personId: visit.personId,
      encounterId: visit.visitId,
      noteId: String(row['note_id']),
    },
    soap: {
      subjective: String(row['soap_subjective']),
      objective: String(row['soap_objective']),
      assessment: String(row['soap_assessment']),
      plan: String(row['soap_plan']),
    },
    state: row['state'] as NoteState,
    authorRef: String(row['author_ref']),
    version: Number(row['version']),
    signedBaseVersion:
      row['signed_base_version'] === null ? null : Number(row['signed_base_version']),
    attestation: (row['attestation'] ?? null) as AthenaAttestation | null,
    copyForwardFrom: null,
    amendmentReason: row['amendment_reason'] === null ? null : String(row['amendment_reason']),
    events: row['events'] as readonly NoteEvent[],
    reconciliationTaskId: null,
  }));
}

/**
 * Inserts a note or overwrites its draft. A signed row is never overwritten: the statement
 * itself skips it, so a save that raced a signature fails instead of changing signed text.
 */
export async function saveNote(exec: VisitSql, note: EncounterNote, at: string): Promise<void> {
  const result = await exec.query(
    `INSERT INTO encounters.visit_note
       (tenant_id, note_id, visit_id, state, version, signed_base_version, soap_subjective,
        soap_objective, soap_assessment, soap_plan, author_ref, amendment_reason, attestation,
        events, saved_at, synthetic)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,true)
     ON CONFLICT (tenant_id, note_id) DO UPDATE SET
       state = EXCLUDED.state, soap_subjective = EXCLUDED.soap_subjective,
       soap_objective = EXCLUDED.soap_objective, soap_assessment = EXCLUDED.soap_assessment,
       soap_plan = EXCLUDED.soap_plan, attestation = EXCLUDED.attestation,
       events = EXCLUDED.events, saved_at = EXCLUDED.saved_at
     WHERE encounters.visit_note.state <> 'signed-in-authority'`,
    [
      note.scope.tenantId,
      note.scope.noteId,
      note.scope.encounterId,
      note.state,
      note.version,
      note.signedBaseVersion,
      note.soap.subjective,
      note.soap.objective,
      note.soap.assessment,
      note.soap.plan,
      note.authorRef,
      note.amendmentReason,
      note.attestation === null ? null : JSON.stringify(note.attestation),
      JSON.stringify(note.events),
      at,
    ],
  );
  if (result.rowCount !== 1) throw new VisitStoreError('A signed note cannot be changed');
}

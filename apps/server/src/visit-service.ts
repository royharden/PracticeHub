import { createHash, randomUUID } from 'node:crypto';

import type {
  NoteState,
  SoapBody,
} from '../../../modules/encounters/src/clinical-contracts.double.js';
import {
  EncounterNoteError,
  EncounterNoteService,
  type EncounterNote,
} from '../../../modules/encounters/src/note-lifecycle.js';
import {
  insertVisit,
  listVisits,
  loadNotes,
  loadVisit,
  loadVisitByAppointment,
  saveNote,
  type Visit,
} from '../../../modules/encounters/src/visit-note-store.js';
import type { Queryable } from '../../../modules/events/src/store.js';
import { appendAuditRecord } from '../../../modules/events/src/store.js';
import type { AuthSession } from '../../../modules/identity/src/authn.js';
import type { RolePermit } from '../../../modules/identity/src/pdp.js';
import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import { loadPaidVisits } from './checkout-visit.js';

export interface VisitDependencies {
  /** Restricted app role, SET LOCAL tenant, one real transaction, rollback on throw. */
  transaction<T>(tenantId: string, operation: (exec: Queryable) => Promise<T>): Promise<T>;
  /** Whole-second UTC instant. */
  now(): string;
}

export function createNativeVisitDependencies(options: {
  readonly pool: TenantPool;
  now(): string;
}): VisitDependencies {
  const runner = createTenantTransactionRunner(options.pool);
  return { transaction: runner.transaction, now: options.now };
}

export interface StaffRole {
  readonly roleKey: string;
  readonly permits: readonly RolePermit[];
}

/** What this staff member may do with visit notes. */
export interface VisitAccess {
  readonly read: boolean;
  readonly write: boolean;
  readonly sign: boolean;
}

/**
 * The role templates decide. Reading and writing follow the clinical-notes permit. Signing
 * (and opening a visit, and a signed addendum) needs the physician role on top of it, so a
 * nurse can draft but not sign and front desk can do neither.
 */
export function visitAccess(roles: readonly StaffRole[]): VisitAccess {
  const permitted = (action: 'view' | 'edit') =>
    roles.some((role) =>
      role.permits.some(
        (permit) => permit.segment === 'clinical-notes' && permit.actions.includes(action),
      ),
    );
  const write = permitted('edit');
  return {
    read: permitted('view'),
    write,
    sign: write && roles.some((role) => role.roleKey === 'physician-app'),
  };
}

export interface VisitNoteView {
  readonly noteId: string;
  readonly kind: 'note' | 'addendum';
  readonly state: NoteState;
  readonly soap: SoapBody;
  readonly authorRef: string;
  readonly reason: string | null;
  readonly signedBy: string | null;
  readonly signedAt: string | null;
}

export interface VisitView {
  readonly visitId: string;
  readonly personId: string;
  readonly patientName: string;
  readonly assignedClinicianRef: string;
  readonly openedAt: string;
  /** `paid` is a signed visit whose checkout is paid in full and not refunded (B-10b). */
  readonly status: 'open' | 'draft' | 'signed' | 'paid';
  /** `withheld` when this role may not read clinical notes; `notes` is then empty. */
  readonly content: 'shown' | 'withheld';
  readonly notes: readonly VisitNoteView[];
}

export interface VisitOverview {
  readonly tenantId: string;
  readonly actorRef: string;
  readonly roles: readonly string[];
  readonly access: VisitAccess;
  readonly visits: ReadonlyArray<
    Pick<VisitView, 'visitId' | 'personId' | 'patientName' | 'openedAt' | 'status'>
  >;
  readonly patients: ReadonlyArray<{ readonly personId: string; readonly name: string }>;
}

export interface VisitService {
  overview(session: AuthSession): Promise<VisitOverview>;
  open(session: AuthSession, request: { readonly personId: string }): Promise<VisitView>;
  /** Opens the visit of a booked appointment, or returns the one already opened from it. */
  openFromAppointment(
    session: AuthSession,
    request: { readonly appointmentId: string },
  ): Promise<VisitView>;
  view(session: AuthSession, request: { readonly visitId: string }): Promise<VisitView>;
  save(
    session: AuthSession,
    request: { readonly visitId: string; readonly soap: SoapBody },
  ): Promise<VisitView>;
  sign(session: AuthSession, request: { readonly visitId: string }): Promise<VisitView>;
  addendum(
    session: AuthSession,
    request: { readonly visitId: string; readonly reason: string; readonly soap: SoapBody },
  ): Promise<VisitView>;
  /** Records that a connection of the wrong role asked for visits and was refused. */
  refuseRole(session: AuthSession, role: string): Promise<void>;
}

export class VisitError extends Error {
  public constructor(
    public readonly code: 'unauthorized' | 'invalid-request' | 'not-found' | 'refused',
    message: string,
  ) {
    super(message);
    this.name = 'VisitError';
  }
}

/** A refusal that is audited as a denied access before the caller hears about it. */
class Refusal extends Error {
  public constructor(
    public readonly action: string,
    public readonly subjectRef: string,
    message: string,
  ) {
    super(message);
  }
}

interface Actor {
  readonly session: AuthSession;
  readonly roles: readonly StaffRole[];
  readonly access: VisitAccess;
}

function status(state: NoteState | null | undefined, paid = false): VisitView['status'] {
  if (state == null) return 'open';
  if (state !== 'signed-in-authority') return 'draft';
  return paid ? 'paid' : 'signed';
}

function validSoap(soap: SoapBody): boolean {
  return (
    typeof soap === 'object' &&
    soap !== null &&
    [soap.subjective, soap.objective, soap.assessment, soap.plan].every(
      (value) => typeof value === 'string' && value.length <= 4000,
    )
  );
}

function validVisitId(value: unknown): value is string {
  return typeof value === 'string' && /^visit-[a-f0-9]{24}$/.test(value);
}

async function loadRoles(
  exec: Queryable,
  session: AuthSession,
  at: string,
): Promise<readonly StaffRole[]> {
  const result = await exec.query(
    `SELECT a.role_key, t.permits
       FROM identity.role_assignment a
       JOIN identity.role_template t ON t.tenant_id = a.tenant_id
        AND t.role_key = a.role_key AND t.version = a.template_version
      WHERE a.tenant_id = $1 AND a.staff_account_id = $2 AND a.staff_person_id = $3
        AND a.status = 'active' AND a.effective_date <= $4::date
      ORDER BY a.role_key`,
    [session.tenantId, session.staffAccountId, session.personId, at],
  );
  return result.rows.map((row) => ({
    roleKey: String(row['role_key']),
    permits: row['permits'] as readonly RolePermit[],
  }));
}

/** Legal name per patient; with `personId`, only that patient. Empty when not a patient here. */
async function patients(exec: Queryable, tenantId: string, personId: string | null) {
  const result = await exec.query(
    `SELECT DISTINCT ON (r.person_id) r.person_id, n.given_name, n.family_name
       FROM identity.patient_record r
       LEFT JOIN identity.person_name n ON n.tenant_id = r.tenant_id
        AND n.person_id = r.person_id AND n.name_kind = 'legal'
      WHERE r.tenant_id = $1 AND r.status = 'active' AND ($2::text IS NULL OR r.person_id = $2)
      ORDER BY r.person_id, n.revision DESC
      LIMIT 200`,
    [tenantId, personId],
  );
  return result.rows.map((row) => ({
    personId: String(row['person_id']),
    name:
      row['family_name'] == null
        ? String(row['person_id'])
        : `${String(row['given_name'])} ${String(row['family_name'])}`,
  }));
}

export function createVisitService(deps: VisitDependencies): VisitService {
  /** The shell reloaded this session row for the request; visits are for staff only. */
  function authenticated(session: AuthSession): AuthSession {
    if (
      !session ||
      session.principal !== 'staff' ||
      session.status !== 'active' ||
      !session.staffAccountId ||
      session.synthetic !== true
    ) {
      throw new VisitError('unauthorized', 'An active synthetic staff session is required.');
    }
    return session;
  }

  /** One tenant transaction per call. A refusal rolls it back, then commits its own audit row. */
  async function run<T>(
    caller: AuthSession,
    operation: (actor: Actor, exec: Queryable, at: string) => Promise<T>,
  ): Promise<T> {
    const session = authenticated(caller);
    const at = deps.now();
    let actor: Actor | undefined;
    try {
      return await deps.transaction(session.tenantId, async (exec) => {
        const roles = await loadRoles(exec, session, at);
        actor = { session, roles, access: visitAccess(roles) };
        return operation(actor, exec, at);
      });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const clinical = actor?.access.write === true;
      await deps.transaction(session.tenantId, (exec) =>
        appendAuditRecord(exec, {
          auditId: `visit-${randomUUID()}`,
          tenantId: session.tenantId,
          stream: 'access',
          action: error.action,
          actorRef: session.personId,
          occurredAt: at,
          subjectRef: error.subjectRef,
          decision: 'deny',
          reason: clinical ? 'treatment' : 'operations',
          synthetic: true,
        }),
      );
      throw new VisitError('refused', error.message);
    }
  }

  async function allowed(exec: Queryable, actor: Actor, at: string, action: string, ref: string) {
    await appendAuditRecord(exec, {
      auditId: `visit-${randomUUID()}`,
      tenantId: actor.session.tenantId,
      stream: 'access',
      action,
      actorRef: actor.session.personId,
      occurredAt: at,
      subjectRef: ref,
      decision: 'allow',
      reason: 'treatment',
      synthetic: true,
    });
  }

  async function requireVisit(exec: Queryable, actor: Actor, visitId: string, lock: boolean) {
    if (!validVisitId(visitId)) throw new VisitError('invalid-request', 'Invalid visit reference.');
    const visit = await loadVisit(exec, actor.session.tenantId, visitId, lock);
    if (!visit) throw new VisitError('not-found', 'This visit is unavailable for this session.');
    return visit;
  }

  async function project(
    exec: Queryable,
    actor: Actor,
    visit: Visit,
    notes: readonly EncounterNote[],
  ): Promise<VisitView> {
    const [patient] = await patients(exec, visit.tenantId, visit.personId);
    const paid = await loadPaidVisits(exec, visit.tenantId, [visit.visitId]);
    return {
      visitId: visit.visitId,
      personId: visit.personId,
      patientName: patient?.name ?? visit.personId,
      assignedClinicianRef: visit.assignedClinicianRef,
      openedAt: visit.openedAt,
      status: status(
        notes.find((note) => note.amendmentReason === null)?.state,
        paid.has(visit.visitId),
      ),
      content: actor.access.read ? 'shown' : 'withheld',
      notes: actor.access.read
        ? notes.map((note) => ({
            noteId: note.scope.noteId,
            kind: note.amendmentReason === null ? 'note' : 'addendum',
            state: note.state,
            soap: note.soap,
            authorRef: note.authorRef,
            reason: note.amendmentReason,
            signedBy: note.attestation?.assignedSignerRef ?? null,
            signedAt: note.attestation?.signedAt ?? null,
          }))
        : [],
    };
  }

  /** Loads the visit's notes under the lifecycle rules, applies one change, stores the result. */
  async function change(
    exec: Queryable,
    actor: Actor,
    at: string,
    visitId: string,
    action: string,
    apply: (
      lifecycle: EncounterNoteService,
      visit: Visit,
      notes: readonly EncounterNote[],
    ) => EncounterNote,
  ): Promise<VisitView> {
    const visit = await requireVisit(exec, actor, visitId, true);
    const notes = await loadNotes(exec, visit);
    const lifecycle = new EncounterNoteService();
    for (const note of notes) lifecycle.restore(note);
    let changed: EncounterNote;
    try {
      changed = apply(lifecycle, visit, notes);
    } catch (error) {
      if (error instanceof EncounterNoteError) throw new Refusal(action, visitId, error.message);
      throw error;
    }
    await saveNote(exec, changed, at);
    await allowed(exec, actor, at, action, visitId);
    return project(exec, actor, visit, await loadNotes(exec, visit));
  }

  /** The simulated signature: the signer attests as themselves, and must be the assigned clinician. */
  function attest(
    lifecycle: EncounterNoteService,
    visit: Visit,
    noteId: string,
    actor: Actor,
    at: string,
  ): EncounterNote {
    lifecycle.approveForTransmission(noteId, actor.session.personId);
    const scope = {
      tenantId: visit.tenantId,
      personId: visit.personId,
      encounterId: visit.visitId,
    };
    return lifecycle.attest(noteId, scope, visit.assignedClinicianRef, {
      assignedSignerRef: actor.session.personId,
      sourceVersion: 'synthetic-simulator',
      signedAt: at,
      attestationRef: `synthetic-attestation:${noteId}`,
      synthetic: true,
    });
  }

  function mustWrite(actor: Actor, action: string, visitId: string): void {
    if (!actor.access.write)
      throw new Refusal(action, visitId, 'Your role cannot write visit notes.');
  }
  function mustSign(actor: Actor, action: string, visitId: string): void {
    if (!actor.access.sign)
      throw new Refusal(action, visitId, 'Your role cannot sign visit notes.');
  }

  return {
    async refuseRole(session, role) {
      await deps.transaction(session.tenantId, (exec) =>
        appendAuditRecord(exec, {
          auditId: `visit-${randomUUID()}`,
          tenantId: session.tenantId,
          stream: 'access',
          action: 'visit-open',
          actorRef: session.personId,
          occurredAt: deps.now(),
          subjectRef: 'visit',
          decision: 'deny',
          reason: 'operations',
          detail: { refusal: 'role-refused', role: /^[a-z-]{1,32}$/.test(role) ? role : 'unknown' },
          synthetic: true,
        }),
      );
    },

    async overview(session) {
      return run(session, async (actor, exec) => {
        const tenantId = actor.session.tenantId;
        const people = await patients(exec, tenantId, null);
        const names = new Map(people.map((person) => [person.personId, person.name]));
        const visits = await listVisits(exec, tenantId);
        const paid = await loadPaidVisits(
          exec,
          tenantId,
          visits.map((visit) => visit.visitId),
        );
        return {
          tenantId,
          actorRef: actor.session.personId,
          roles: actor.roles.map((role) => role.roleKey),
          access: actor.access,
          visits: visits.map((visit) => ({
            visitId: visit.visitId,
            personId: visit.personId,
            patientName: names.get(visit.personId) ?? visit.personId,
            openedAt: visit.openedAt,
            status: status(visit.noteState, paid.has(visit.visitId)),
          })),
          patients: people,
        };
      });
    },

    async open(session, request) {
      if (
        typeof request.personId !== 'string' ||
        !/^[a-z0-9][a-z0-9-]{0,63}$/.test(request.personId)
      )
        throw new VisitError('invalid-request', 'Choose a patient.');
      return run(session, async (actor, exec, at) => {
        mustSign(actor, 'visit-opened', request.personId);
        if ((await patients(exec, actor.session.tenantId, request.personId)).length !== 1)
          throw new VisitError('not-found', 'This patient is unavailable for this session.');
        const visit: Visit = {
          tenantId: actor.session.tenantId,
          visitId: `visit-${createHash('sha256').update(randomUUID()).digest('hex').slice(0, 24)}`,
          personId: request.personId,
          assignedClinicianRef: actor.session.personId,
          appointmentId: null,
          openedAt: at,
        };
        await insertVisit(exec, visit);
        await allowed(exec, actor, at, 'visit-opened', visit.visitId);
        return project(exec, actor, visit, []);
      });
    },

    async openFromAppointment(session, request) {
      const appointmentId = request.appointmentId;
      if (typeof appointmentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(appointmentId))
        throw new VisitError('invalid-request', 'Invalid appointment reference.');
      return run(session, async (actor, exec, at) => {
        mustSign(actor, 'visit-opened', appointmentId);
        const tenantId = actor.session.tenantId;
        const existing = await loadVisitByAppointment(exec, tenantId, appointmentId);
        if (existing) return project(exec, actor, existing, await loadNotes(exec, existing));
        // Read at the moment of opening: a cancelled or moved-away appointment opens no visit.
        const booked = await exec.query(
          `SELECT patient_id FROM sched.appointment
            WHERE tenant_id = $1 AND appointment_id = $2 AND state = 'booked'`,
          [tenantId, appointmentId],
        );
        const patientId = booked.rows[0]?.['patient_id'];
        if (typeof patientId !== 'string')
          throw new VisitError('not-found', 'This appointment is not booked in this practice.');
        const visit: Visit = {
          tenantId,
          visitId: `visit-${createHash('sha256').update(randomUUID()).digest('hex').slice(0, 24)}`,
          personId: patientId,
          assignedClinicianRef: actor.session.personId,
          appointmentId,
          openedAt: at,
        };
        await insertVisit(exec, visit);
        await allowed(exec, actor, at, 'visit-opened', visit.visitId);
        return project(exec, actor, visit, []);
      });
    },

    async view(session, request) {
      return run(session, async (actor, exec) => {
        const visit = await requireVisit(exec, actor, request.visitId, false);
        return project(exec, actor, visit, await loadNotes(exec, visit));
      });
    },

    async save(session, request) {
      if (!validSoap(request.soap)) throw new VisitError('invalid-request', 'Invalid note text.');
      return run(session, async (actor, exec, at) => {
        const action = 'visit-note-saved';
        if (validVisitId(request.visitId)) mustWrite(actor, action, request.visitId);
        return change(exec, actor, at, request.visitId, action, (lifecycle, visit, notes) => {
          const note = notes.find((candidate) => candidate.amendmentReason === null);
          return note
            ? lifecycle.reviseDraft(note.scope.noteId, request.soap)
            : lifecycle.openDraft(
                {
                  tenantId: visit.tenantId,
                  personId: visit.personId,
                  encounterId: visit.visitId,
                  noteId: `note-${visit.visitId.slice('visit-'.length)}`,
                },
                request.soap,
                actor.session.personId,
              );
        });
      });
    },

    async sign(session, request) {
      return run(session, async (actor, exec, at) => {
        const action = 'visit-note-signed';
        if (validVisitId(request.visitId)) mustSign(actor, action, request.visitId);
        return change(exec, actor, at, request.visitId, action, (lifecycle, visit, notes) => {
          const note = notes.find((candidate) => candidate.amendmentReason === null);
          if (!note) throw new EncounterNoteError('save the note before signing it');
          return attest(lifecycle, visit, note.scope.noteId, actor, at);
        });
      });
    },

    async addendum(session, request) {
      if (
        !validSoap(request.soap) ||
        typeof request.reason !== 'string' ||
        request.reason.length > 500
      )
        throw new VisitError('invalid-request', 'Invalid addendum.');
      return run(session, async (actor, exec, at) => {
        const action = 'visit-note-addendum-signed';
        if (validVisitId(request.visitId)) mustSign(actor, action, request.visitId);
        return change(exec, actor, at, request.visitId, action, (lifecycle, visit, notes) => {
          // Each addendum amends the newest signed text, so a second addendum follows the first.
          const base = notes.findLast((note) => note.state === 'signed-in-authority');
          if (!base) throw new EncounterNoteError('an addendum requires a signed note');
          const added = lifecycle.amend(
            base.scope.noteId,
            request.reason,
            request.soap,
            actor.session.personId,
          );
          return attest(lifecycle, visit, added.scope.noteId, actor, at);
        });
      });
    },
  };
}

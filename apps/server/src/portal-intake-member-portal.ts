import { createHash, randomUUID } from 'node:crypto';
import { CapabilityDeniedError, type CapabilityGrant } from '@practicehub/platform-core';

import { auditInputForAuthorityDecision } from '../../../modules/audit-evidence/src/audit.js';
import { appendAuditRecord, type Queryable } from '../../../modules/events/src/store.js';
import { loadWorkItem } from '../../../modules/events/src/workitem-store.js';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';
import { submitIntakeCommand } from '../../../modules/portal-intake/src/commands/submit-intake.command.js';
import {
  collectionConsentEvidenceHash,
  linkAndPersistCollectionConsentToPerson,
} from '../../../modules/portal-intake/src/intake.js';
import { PracticeHubIntakeReadStore } from '../../../modules/portal-intake/src/intake-read-store.js';
import {
  IntakeError,
  type CollectionConsentEvent,
} from '../../../modules/portal-intake/src/intake-types.js';
import {
  PracticeHubIntakeAttemptAdapter,
  PracticeHubIntakeRepository,
  PracticeHubWorkItemAdapter,
} from '../../../modules/portal-intake/src/ports.js';
import { syntheticPortalIntakeDefinition } from '../../../modules/portal-intake/src/seed-data.js';
import {
  renderMemberHomePage,
  renderMemberMessagePage,
  renderMemberSignInPage,
  type MemberAppointmentRow,
  type MemberIntakeRow,
} from '../../web/src/portal-intake/portal-intake-pages.js';
import {
  capabilityRefusal,
  createSyntheticPortalIntakeHttp,
  foreignOrigin,
  loadPortalSession,
  memberCookieValue,
  portalResponse,
  type MemberHttpOptions,
} from './portal-intake-synthetic-http.js';

export interface MemberPortalOptions extends MemberHttpOptions {
  /** `ph_member` value of the one enrolled synthetic member. Sign-in is server-selected. */
  enrolledCookie(): string;
  /** The front-desk person who owns a new member intake in the work queue, or null. */
  frontDeskOwner(exec: Queryable, tenantId: string): Promise<string | null>;
  /** The tenant's stored capability grants, read inside the request's transaction. */
  loadGrants(exec: Queryable, tenantId: string): Promise<readonly CapabilityGrant[]>;
}

export interface MemberIntakeForm {
  readonly requestId: string;
  readonly contactEmail: string;
  readonly urgency: 'routine' | 'emergency';
  readonly healthGoal: string;
  readonly consent: boolean;
}

const formFields = ['requestId', 'contactEmail', 'urgency', 'healthGoal', 'consent'];

/** The submitted form, or null when any field is missing, unknown, repeated or out of range. */
export function parseMemberIntakeForm(body: string): MemberIntakeForm | null {
  const params = new URLSearchParams(body);
  const keys = [...params.keys()];
  if (keys.some((key) => !formFields.includes(key)) || new Set(keys).size !== keys.length)
    return null;
  const requestId = params.get('requestId') ?? '';
  const contactEmail = (params.get('contactEmail') ?? '').trim();
  const urgency = params.get('urgency');
  const healthGoal = (params.get('healthGoal') ?? '').trim();
  const consent = params.get('consent');
  if (
    !/^[a-z0-9-]{1,48}$/.test(requestId) ||
    contactEmail.length > 200 ||
    !/^[^@\s]+@[^@\s]+$/.test(contactEmail) ||
    (urgency !== 'routine' && urgency !== 'emergency') ||
    healthGoal.length > 500 ||
    (consent !== null && consent !== 'yes')
  )
    return null;
  return { requestId, contactEmail, urgency, healthGoal, consent: consent === 'yes' };
}

/** The signed-in member's own intakes, newest first, with the front desk's task status. */
async function ownIntakes(
  exec: Queryable,
  tenantId: string,
  personId: string,
): Promise<MemberIntakeRow[]> {
  const result = await exec.query(
    `SELECT intake_ref,status,submitted_at,work_item_ref FROM portal_intake.intake_submission
      WHERE tenant_id=$1 AND governed_person_ref=$2 AND synthetic=true
      ORDER BY submitted_at DESC, intake_ref LIMIT 20`,
    [tenantId, personId],
  );
  const rows: MemberIntakeRow[] = [];
  for (const row of result.rows) {
    const submitted = row['submitted_at'];
    const task =
      typeof row['work_item_ref'] === 'string'
        ? await loadWorkItem(exec, row['work_item_ref'])
        : null;
    rows.push({
      intakeRef: String(row['intake_ref']),
      status: row['status'] as MemberIntakeRow['status'],
      submittedAt: submitted instanceof Date ? submitted.toISOString() : String(submitted),
      frontDesk: task && task.subjectRef === row['intake_ref'] ? task.status : null,
    });
  }
  return rows;
}

/** The signed-in member's own booked appointments that have not ended, soonest first. A
 * cancelled or moved-away appointment is no longer `booked`, so it is not listed. */
async function upcomingAppointments(
  exec: Queryable,
  tenantId: string,
  personId: string,
  at: string,
): Promise<MemberAppointmentRow[]> {
  const result = await exec.query(
    `SELECT appointment_id, provider_id, lower(appointment_range) AS starts_at
       FROM sched.appointment
      WHERE tenant_id=$1 AND patient_id=$2 AND state='booked' AND synthetic=true
        AND upper(appointment_range) > $3::timestamptz
      ORDER BY lower(appointment_range), appointment_id LIMIT 20`,
    [tenantId, personId, at],
  );
  return result.rows.map((row) => {
    const starts = row['starts_at'];
    const start = starts instanceof Date ? starts.toISOString() : String(starts);
    return {
      appointmentId: String(row['appointment_id']),
      providerId: String(row['provider_id']),
      date: start.slice(0, 10),
      time: start.slice(11, 16),
    };
  });
}

/**
 * The member portal under /member. `GET /member/intake?patient=..&intake=..` stays the audited
 * view handler, unchanged. Added here: the sign-in page and `POST /member/session`, the member's
 * own page (`GET /member/intake`: their intakes with status, and the form) and
 * `POST /member/intake`, which runs the module's submit command for the signed-in member only.
 * The person is always the session's; the form cannot name a patient.
 */
export function createMemberPortalHttp(options: MemberPortalOptions) {
  const view = createSyntheticPortalIntakeHttp(options);
  const signInFirst = () => portalResponse(303, undefined, { location: '/member' });

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/member/intake' && url.search !== '') return view(request);
    const allowed: Readonly<Record<string, readonly string[]>> = {
      '/member': ['GET'],
      '/member/session': ['POST'],
      '/member/intake': ['GET', 'POST'],
    };
    if (!allowed[path]) return portalResponse(404);
    if (!allowed[path].includes(request.method)) return portalResponse(405);
    const post = request.method === 'POST';
    if (
      foreignOrigin(request, options.origin) ||
      (post && request.headers.get('origin') !== options.origin)
    )
      return portalResponse(403);
    if (url.search !== '') return portalResponse(400);

    if (path === '/member') return portalResponse(200, renderMemberSignInPage());

    let signedIn: { tenantId: string; actorRef: string; at: string } | undefined;
    try {
      if (path === '/member/session') {
        const cookie = options.enrolledCookie();
        const member = await options.authenticateMember(cookie);
        const active =
          member !== null &&
          (await options.transaction(
            member.tenantId,
            async (exec) => (await loadPortalSession(exec, member, options.now)) !== null,
          ));
        if (!active)
          return portalResponse(
            401,
            renderMemberSignInPage('The member session is unavailable. Restart the demo.'),
          );
        return portalResponse(303, undefined, {
          location: '/member/intake',
          'set-cookie': `ph_member=${cookie}; HttpOnly; SameSite=Strict; Path=/member`,
        });
      }

      const cookie = memberCookieValue(request);
      const member = cookie ? await options.authenticateMember(cookie) : null;
      if (!member) return signInFirst();
      if (
        post &&
        request.headers.get('content-type')?.split(';')[0]?.trim() !==
          'application/x-www-form-urlencoded'
      )
        return portalResponse(415);
      const form = post ? parseMemberIntakeForm(await request.text()) : undefined;
      if (form === null)
        return portalResponse(
          400,
          renderMemberMessagePage('Intake not sent', 'Check the form fields and try again.'),
        );

      return await options.transaction(member.tenantId, async (exec) => {
        const loaded = await loadPortalSession(exec, member, options.now);
        if (!loaded || loaded.session.status !== 'active') return signInFirst();
        const { session, at } = loaded;
        const tenantId = member.tenantId;
        const actorRef = 'synthetic-portal:' + session.personId;
        signedIn = { tenantId, actorRef, at };
        const home = async (status: number, notice?: string) =>
          portalResponse(
            status,
            renderMemberHomePage({
              tenantId,
              personId: session.personId,
              intakes: await ownIntakes(exec, tenantId, session.personId),
              appointments: await upcomingAppointments(exec, tenantId, session.personId, at),
              requestId: randomUUID(),
              ...(notice ? { notice } : {}),
            }),
          );
        if (!form) return home(200);

        const suffix = createHash('sha256')
          .update(`${tenantId}|${session.personId}|${form.requestId}`, 'utf8')
          .digest('hex')
          .slice(0, 24);
        const intakeRef = `intake-${suffix}`;
        const done = () => portalResponse(303, undefined, { location: '/member/intake' });
        // The same form sent twice is the same intake: answer with the status page.
        if (await new PracticeHubIntakeReadStore(exec, tenantId).loadSubmission(intakeRef))
          return done();
        const ownerRef = await options.frontDeskOwner(exec, tenantId);
        if (!ownerRef)
          return portalResponse(
            503,
            renderMemberMessagePage(
              'Intake not sent',
              'The front desk is unavailable, so nothing was saved. Try again later.',
            ),
          );
        const evidence = {
          intakeRef,
          prospectRef: `prospect-${suffix}`,
          decision: form.consent ? ('granted' as const) : ('declined' as const),
          quizVersion: syntheticPortalIntakeDefinition.version,
          noticeVersion: 'synthetic-v1',
          embeddingOrigin: 'synthetic-member-portal',
          occurredAt: at,
        };
        const consent: CollectionConsentEvent = {
          ...evidence,
          tenantId,
          eventId: `consent-${suffix}`,
          purpose: 'quiz-collection',
          evidenceRef: `synthetic-consent:${suffix}`,
          evidenceHash: collectionConsentEvidenceHash(evidence),
          synthetic: true,
        };
        const records = new PracticeHubIntakeRepository(exec);
        const invocation = submitIntakeCommand.invoke(
          capabilityRegistryV1,
          await options.loadGrants(exec, tenantId),
          { tenantId, scope: {} },
          {
            workItems: new PracticeHubWorkItemAdapter(exec),
            attempts: new PracticeHubIntakeAttemptAdapter(exec, tenantId),
            records,
            uploads: {
              receive: async () => {
                throw new IntakeError('the member intake form takes no upload');
              },
            },
            intake: {
              tenantId,
              intakeRef,
              prospectRef: evidence.prospectRef,
              definition: syntheticPortalIntakeDefinition,
              channel: 'primary-web',
              embeddingOrigin: evidence.embeddingOrigin,
              explicitConsentControl: form.consent,
              collectionConsent: consent,
              fields: {
                'contact-email': form.contactEmail,
                'urgency-screen': form.urgency,
                location: 'synthetic-local',
              },
              healthAnswers: form.healthGoal ? { 'health-goal': form.healthGoal } : {},
              attemptKey: `attempt-${suffix}`,
              responseDueAt: new Date(Date.parse(at) + 3_600_000).toISOString().replace('.000', ''),
              ownerRef,
              occurredAt: at,
              synthetic: true,
            },
          },
        );
        const result = await invocation.result;
        // Without consent the module saves nothing; say so and offer the form again.
        if (result.outcome === 'declined')
          return home(200, 'Nothing was saved, because consent was not given.');
        // The intake is the signed-in member's own: bind it to their person, so their status
        // list and the audited view route find it under them and under nobody else.
        await linkAndPersistCollectionConsentToPerson(
          records,
          result.consentLog,
          consent.eventId,
          `subject-${suffix}`,
          session.personId,
          at,
        );
        await exec.query(
          `UPDATE portal_intake.intake_submission SET governed_person_ref=$3
            WHERE tenant_id=$1 AND intake_ref=$2 AND governed_person_ref IS NULL`,
          [tenantId, intakeRef, session.personId],
        );
        await appendAuditRecord(
          exec,
          auditInputForAuthorityDecision(invocation.decision, {
            auditId: `intake-${suffix}`,
            actorRef,
            occurredAt: at,
          }),
        );
        return done();
      });
    } catch (error) {
      if (error instanceof CapabilityDeniedError && signedIn)
        return capabilityRefusal(options.transaction, signedIn, error);
      // The transaction rolled back: nothing of a refused intake is kept.
      if (error instanceof IntakeError)
        return portalResponse(
          400,
          renderMemberMessagePage('Intake not sent', 'The intake was refused. Nothing was saved.'),
        );
      return portalResponse(500);
    }
  };
}

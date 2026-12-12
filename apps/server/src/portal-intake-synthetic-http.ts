import { createHash, randomUUID } from 'node:crypto';
import { CapabilityDeniedError, type CapabilityGrant } from '@practicehub/platform-core';
import {
  assertAuthorityRecordWellFormed,
  pdpPolicyV1,
  requireStepUp,
  strictestSessionPolicy,
  type AuthorityRecord,
  type AuthSession,
  type PdpActor,
} from '@practicehub/identity';
import { auditInputForAuthorityDecision } from '../../../modules/audit-evidence/src/audit.js';
import { appendAuditRecord, type Queryable } from '../../../modules/events/src/store.js';
import { createAuthSessionLoader } from '../../../modules/identity/src/auth-session-store.js';
import {
  PracticeHubIntakeReadStore,
  type PersistedIntakeSubmission,
} from '../../../modules/portal-intake/src/intake-read-store.js';
import type {
  PortalViewRequestV1,
  PortalAuthorizationContext,
} from '../../../modules/portal-intake/src/accessibility-types.js';
import { TrustedPortalAuthorizationAdapter } from '../../../modules/portal-intake/src/proxy-intake-view.js';
import { renderSyntheticPortalPage } from '../../web/src/portal-intake/portal-intake-view.js';

export interface MemberHttpOptions {
  origin: string;
  // Authenticate the opaque member cookie in the host's own member session store.
  authenticateMember(cookie: string): Promise<{ tenantId: string; sessionId: string } | null>;
  now(): string;
  transaction<T>(tenantId: string, operation: (exec: Queryable) => Promise<T>): Promise<T>;
  loadPresentation(
    exec: Queryable,
    submission: PersistedIntakeSubmission,
    session: AuthSession,
  ): Promise<{
    page: Pick<
      PortalViewRequestV1,
      'definition' | 'overlay' | 'overlayPin' | 'preferences' | 'language'
    >;
    context: Pick<
      PortalAuthorizationContext,
      | 'partitionTags'
      | 'providerState'
      | 'patientState'
      | 'subjectPatientRecordId'
      | 'fulfilledObligations'
    >;
    grants: readonly CapabilityGrant[];
  } | null>;
}

const currentAuthoritySql = `SELECT latest.* FROM (
 SELECT DISTINCT ON (authority_id) tenant_id AS "tenantId", authority_id AS "authorityId", version, kind,
 grantee_person_id AS "granteePersonId", subject_person_id AS "subjectPersonId", scope, jurisdiction,
 evidence_ref AS "evidenceRef", triggering_evidence_ref AS "triggeringEvidenceRef",
 written_consent_ref AS "writtenConsentRef", consent_captured_on::text AS "consentCapturedOn",
 confidential_access_basis_ref AS "confidentialAccessBasisRef", effective_date::text AS "effectiveDate",
 expires_on::text AS "expiresOn", renewal_owner_ref AS "renewalOwnerRef", verified_by AS "verifiedBy",
 status, supersedes_version AS "supersedesVersion", ended_reason AS "endedReason", decided_by AS "decidedBy", synthetic
 FROM identity.authority_record WHERE tenant_id=$1 ORDER BY authority_id,version DESC
) latest WHERE "granteePersonId"=$2 AND "subjectPersonId"=$3 AND synthetic=true`;

export function portalResponse(
  status: number,
  html?: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(html ?? null, {
    status,
    headers: {
      'cache-control': 'private, no-store',
      vary: 'Cookie',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-type': 'text/html; charset=utf-8',
      ...extra,
    },
  });
}
const response = portalResponse;

/** True when the request did not come to, and from, the configured loopback origin. */
export function foreignOrigin(request: Request, expected: string): boolean {
  const host = request.headers.get('host');
  const source = request.headers.get('origin');
  return (
    new URL(request.url).origin !== expected ||
    (host !== null && host !== new URL(expected).host) ||
    (source !== null && source !== expected) ||
    ['same-site', 'cross-site'].includes(request.headers.get('sec-fetch-site') ?? '')
  );
}

/** The single well-formed `ph_member` cookie value, or null. */
export function memberCookieValue(request: Request): string | null {
  const cookies = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('ph_member='));
  const cookie = cookies[0]?.slice('ph_member='.length);
  return cookies.length === 1 && cookie && /^[A-Za-z0-9_-]{1,256}$/.test(cookie) ? cookie : null;
}

/**
 * The member's session from its database row, inside the caller's tenant transaction: an active,
 * synthetic portal session or null. Locks the row so eligibility is stable through the shared
 * loader's activity update.
 */
export async function loadPortalSession(
  exec: Queryable,
  member: { tenantId: string; sessionId: string },
  now: () => string,
): Promise<{ session: AuthSession; at: string } | null> {
  const eligibility = await exec.query(
    `SELECT principal, synthetic FROM identity.auth_session
     WHERE tenant_id=$1 AND session_id=$2 FOR NO KEY UPDATE`,
    [member.tenantId, member.sessionId],
  );
  if (
    eligibility.rows.length !== 1 ||
    eligibility.rows[0]?.principal !== 'portal' ||
    eligibility.rows[0].synthetic !== true
  )
    return null;
  const at = now();
  const session = await createAuthSessionLoader({
    tenantForSession: () => member.tenantId,
    now: () => at,
    transaction: (_tenant, operation) => operation(exec),
  })(member.sessionId);
  if (!session || session.principal !== 'portal' || !session.synthetic) return null;
  return { session, at };
}

/**
 * A capability check threw, so the request's transaction rolled back. Record the decision in a
 * transaction of its own and answer 403 only after it commits (as the staff journey does); if it
 * cannot be recorded, the answer is 500.
 */
export async function capabilityRefusal(
  transaction: MemberHttpOptions['transaction'],
  signedIn: { tenantId: string; actorRef: string; at: string },
  error: CapabilityDeniedError,
): Promise<Response> {
  const { tenantId, actorRef, at } = signedIn;
  try {
    await transaction(tenantId, (exec) =>
      appendAuditRecord(
        exec,
        auditInputForAuthorityDecision(error.decision, {
          auditId: 'deny-' + randomUUID(),
          actorRef,
          occurredAt: at,
        }),
      ),
    );
  } catch {
    return portalResponse(500);
  }
  return portalResponse(403);
}

/**
 * GET /member/intake for one signed-in member. Audit rule: a request that is not a signed-in
 * portal session (401) or is malformed (400) writes nothing. A signed-in member refused before
 * the policy decision (unknown or foreign intake, no granted consent, presentation not available,
 * authority row that does not match) gets an empty 403 and exactly one access/deny row with its
 * own denial_code. A capability denial (the stored portal.intake grant does not allow the page)
 * rolls the request back, then writes one authority-decision/deny row in its own transaction
 * before the 403. If a refusal's row cannot be written the answer is 500: a refusal is never
 * returned without its record.
 */
export function createSyntheticPortalIntakeHttp(options: MemberHttpOptions) {
  const origin = new URL(options.origin);
  if (
    origin.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    origin.origin !== options.origin
  ) {
    throw new Error('A synthetic loopback origin is required');
  }
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/member/intake') return response(404);
    if (request.method !== 'GET') return response(405);
    if (foreignOrigin(request, options.origin)) return response(403);
    const patientRef = url.searchParams.get('patient'),
      intakeRef = url.searchParams.get('intake');
    if (
      !patientRef ||
      !intakeRef ||
      [...url.searchParams].length !== 2 ||
      ![patientRef, intakeRef].every((id) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
    )
      return response(400);
    const cookie = memberCookieValue(request);
    if (!cookie) return response(401);
    // Set once the portal session is proven, for the capability refusal recorded in the catch.
    let signedIn: { tenantId: string; actorRef: string; at: string } | undefined;
    try {
      const member = await options.authenticateMember(cookie);
      if (!member) return response(401);
      return await options.transaction(member.tenantId, async (exec) => {
        const loaded = await loadPortalSession(exec, member, options.now);
        if (!loaded) return response(401);
        const { session, at } = loaded;
        signedIn = {
          tenantId: member.tenantId,
          actorRef: 'synthetic-portal:' + session.personId,
          at,
        };
        // An authenticated member refused before any policy decision still leaves one access row,
        // so a session walking other patients' ids is visible. The row names the session's own
        // person and the requested intake reference, never the requested patient.
        const refuse = async (denialCode: string) => {
          await appendAuditRecord(exec, {
            auditId: 'portal-' + randomUUID() + '-refused',
            tenantId: member.tenantId,
            stream: 'access',
            action: 'portal-intake-view',
            actorRef: 'synthetic-portal:' + session.personId,
            subjectRef: intakeRef,
            decision: 'deny',
            reason: 'patient-request',
            detail: { denial_code: denialCode },
            occurredAt: at,
            synthetic: true,
          });
          return response(403);
        };
        const store = new PracticeHubIntakeReadStore(exec, member.tenantId);
        const submission = await store.loadSubmission(intakeRef);
        if (!submission?.synthetic || submission.governedPersonRef !== patientRef)
          return refuse('intake-not-governed-by-requested-patient');
        const consent = (await store.loadCollectionConsentLog(intakeRef))
          .filter((e) => e.sourceEventId === undefined)
          .at(-1);
        if (
          !consent ||
          consent.decision !== 'granted' ||
          consent.prospectRef !== submission.prospectRef
        )
          return refuse('collection-consent-not-granted');
        const resources = await options.loadPresentation(exec, submission, session);
        if (
          !resources ||
          resources.page.definition.definitionId !== submission.definitionId ||
          resources.page.definition.version !== submission.definitionVersion
        )
          return refuse('presentation-not-available');
        const subject = patientRef as AuthSession['personId'];
        const actorRef = 'synthetic-portal:' + session.personId;
        let actor: PdpActor;
        if (subject === session.personId)
          actor = { kind: 'patient', actorRef, personId: session.personId };
        else {
          const { rows } = await exec.query(currentAuthoritySql, [
            member.tenantId,
            session.personId,
            subject,
          ]);
          const records: AuthorityRecord[] = [];
          for (const row of rows) {
            const record = Object.fromEntries(
              Object.entries(row).filter(
                ([key, value]) => value !== null || key === 'jurisdiction',
              ),
            ) as unknown as AuthorityRecord;
            assertAuthorityRecordWellFormed(record);
            if (
              record.tenantId !== member.tenantId ||
              record.granteePersonId !== session.personId ||
              record.subjectPersonId !== subject ||
              !record.synthetic
            )
              return refuse('authority-record-mismatch');
            if (record.effectiveDate <= at.slice(0, 10)) records.push(record);
          }
          actor = {
            kind: 'proxy',
            actorRef,
            personId: session.personId,
            authorityRecords: records,
          };
        }
        const trustedAuthorization = new TrustedPortalAuthorizationAdapter({
          append: async (input) => {
            const record = await appendAuditRecord(exec, input);
            return {
              auditId: record.auditId,
              tenantId: record.tenantId,
              entryHash: record.entryHash,
              inputHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
              immutable: true,
              synthetic: true,
            };
          },
        });
        const html = await renderSyntheticPortalPage({ patientRef, intakeRef }, async () => ({
          session,
          grants: resources.grants,
          trustedAuthorization,
          request: {
            ...resources.page,
            intakeRef,
            prospectRef: submission.prospectRef,
            collectionConsent: consent,
            actorRole: actor.kind,
            operation: 'render',
            synthetic: true,
            authorization: {
              ...resources.context,
              policy: pdpPolicyV1,
              tenantId: member.tenantId,
              actor,
              subjectPersonId: subject,
              purpose: 'patient-request',
              stepUpSatisfied: requireStepUp(
                session,
                { role: 'portal', ...strictestSessionPolicy },
                at,
              ).satisfied,
              occurredAt: at,
              auditIdPrefix: 'portal-' + randomUUID(),
            },
          },
        }));
        return html === null ? response(403) : response(200, html);
      });
    } catch (error) {
      if (!(error instanceof CapabilityDeniedError) || !signedIn) return response(500);
      return capabilityRefusal(options.transaction, signedIn, error);
    }
  };
}

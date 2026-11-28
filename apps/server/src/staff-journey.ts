import { randomUUID } from 'node:crypto';

import { auditInputForAuthorityDecision } from '../../../modules/audit-evidence/src/audit.js';
import {
  openDurableBlobSession,
  type DurableBlobStorage,
} from '../../../modules/documents/src/durable-blob-session.js';
import {
  loadDocumentHistory,
  appendDocumentHistory,
  type DocumentHistory,
} from '../../../modules/documents/src/document-history-store.js';
import type { DocumentEvent } from '../../../modules/documents/src/document.js';
import type { Queryable } from '../../../modules/events/src/store.js';
import type { WorklistEntry } from '../../../modules/events/src/worklist.js';
import type { AuthSession } from '../../../modules/identity/src/authn.js';
import type { ElevationBasis, PreAuthSession } from '../../../modules/identity/src/elevation.js';
import type { CapabilityGrant } from '../../../modules/platform-core/src/capability.js';
import type { CollectionConsentEvent } from '../../../modules/portal-intake/src/intake-types.js';
import {
  appendDocumentEvent,
  documentFiledAuditInput,
  observableAttributeNames,
  receiveDocument,
} from '../../../modules/documents/src/document.js';
import { hashContent } from '../../../modules/documents/src/blob.js';
import { appendDocumentVersion, currentVersion } from '../../../modules/documents/src/records.js';
import { fileDocumentCommand } from '../../../modules/documents/src/commands/file-document.command.js';
import { amendDocumentCommand } from '../../../modules/documents/src/commands/amend-document.command.js';
import { appendAuditRecord } from '../../../modules/events/src/store.js';
import { buildWorklist, loadWorkItem } from '../../../modules/events/src/workitem-store.js';
import { evaluateIdle, strictestSessionPolicy } from '../../../modules/identity/src/authn.js';
import { completeElevation } from '../../../modules/identity/src/elevation.js';
import {
  CapabilityDeniedError,
  requireCapability,
} from '../../../modules/platform-core/src/capability.js';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';
import { submitIntakeCommand } from '../../../modules/portal-intake/src/commands/submit-intake.command.js';
import {
  collectionConsentEvidenceHash,
  linkAndPersistCollectionConsentToPerson,
} from '../../../modules/portal-intake/src/intake.js';
import {
  PracticeHubIntakeAttemptAdapter,
  PracticeHubIntakeRepository,
  PracticeHubWorkItemAdapter,
} from '../../../modules/portal-intake/src/ports.js';
import { syntheticPortalIntakeDefinition } from '../../../modules/portal-intake/src/seed-data.js';
import { createEsignStub } from '../../../sims/esign-sim/src/index.js';
import {
  PracticeHubIntakeReadStore,
  type PersistedIntakeSubmission,
} from '../../../modules/portal-intake/src/intake-read-store.js';
import {
  createAuthSessionLoader,
  type AuthSessionLoaderOptions,
} from '../../../modules/identity/src/auth-session-store.js';
import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';

/** Server-only authenticated scenario. Never deserialize this from a browser request. */
export interface StaffJourneyContext {
  readonly session: AuthSession;
  readonly grants: readonly CapabilityGrant[];
  readonly preAuth: PreAuthSession;
  readonly elevation: ElevationBasis;
}

export interface StaffJourneyDependencies {
  /** Trusted server session lookup; must reload revocation state on every call. */
  resolveSession(sessionId: string): Promise<StaffJourneyContext | null>;
  /** Restricted app role, SET LOCAL tenant, one real transaction, rollback on throw. */
  transaction<T>(tenantId: string, operation: (exec: Queryable) => Promise<T>): Promise<T>;
  readonly documents: {
    readonly load: typeof loadDocumentHistory;
    readonly append: typeof appendDocumentHistory;
  };
  /** Host supplies a native per-tenant adapter factory, never a MinIO SDK Client. */
  blobStorage(tenantId: string): DurableBlobStorage;
  readonly persistence: { readonly database: 'postgres'; readonly blobs: 'durable' | 'volatile' };
  /** Actual server clock as a whole-second UTC instant, matching frozen intake/audit contracts. */
  now(): string;
}

export interface StaffIntakeRequest {
  readonly requestId: string;
  readonly collectionConsent: boolean;
  readonly contactEmail: string;
  readonly urgency: 'routine' | 'emergency';
  readonly documentText: string;
}

export interface StaffDocumentRequest {
  readonly documentId: string;
}
export interface StaffSignRequest extends StaffDocumentRequest {
  readonly expectedVersion: number;
}
export interface StaffConsentRequest extends StaffDocumentRequest {
  readonly granted: boolean;
}
export interface StaffJourneyStatus {
  readonly mode: 'synthetic-simulated';
  readonly tenantId: string;
  readonly actorRef: string;
  readonly identity: 'verified' | 'withheld';
  readonly persistence: StaffJourneyDependencies['persistence'];
}
export interface StaffIntakeResult {
  readonly outcome: 'declined' | 'submitted';
  readonly intakeRef?: string;
  readonly documentId?: string;
  readonly workItemRef?: string;
}
export interface StaffDocumentResult {
  readonly documentId: string;
  readonly status: 'quarantined' | 'filed' | 'signed';
  readonly version: number;
  readonly collectionConsent: 'granted' | 'declined';
  readonly signatureMode: 'synthetic-simulator';
}
export interface StaffAuditView {
  readonly auditId: string;
  readonly action: string;
  readonly decision: string | null;
  readonly subjectRef: string | null;
  readonly entryHash: string;
}
export interface StaffJourneyService {
  status(sessionId: string): Promise<StaffJourneyStatus>;
  submit(sessionId: string, request: StaffIntakeRequest): Promise<StaffIntakeResult>;
  document(sessionId: string, request: StaffDocumentRequest): Promise<StaffDocumentResult>;
  consent(sessionId: string, request: StaffConsentRequest): Promise<StaffDocumentResult>;
  file(sessionId: string, request: StaffDocumentRequest): Promise<StaffDocumentResult>;
  sign(sessionId: string, request: StaffSignRequest): Promise<StaffDocumentResult>;
  queue(sessionId: string): Promise<readonly WorklistEntry[]>;
  audit(sessionId: string): Promise<readonly StaffAuditView[]>;
}

export class StaffJourneyError extends Error {
  public constructor(
    public readonly code:
      'unauthorized' | 'invalid-request' | 'not-found' | 'refused' | 'dependency-unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'StaffJourneyError';
  }
}

function requestKeys(value: object, allowed: readonly string[]): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new StaffJourneyError('invalid-request', 'Unexpected request fields');
  }
}

function documentId(request: StaffDocumentRequest): void {
  if (
    typeof request.documentId !== 'string' ||
    !/^document-[a-f0-9]{24}$/.test(request.documentId)
  ) {
    throw new StaffJourneyError('invalid-request', 'Invalid document reference');
  }
}

/** The attribute NAMES a text shows, never their values; quarantine requires at least one. */
function observedNames(text: string) {
  return observableAttributeNames.filter((name) => text.includes(`${name}:`));
}

function verifiedPerson(context: StaffJourneyContext, at: string): string {
  const challenge = context.elevation.consumedChallenge;
  if (
    context.preAuth.tenantId !== context.session.tenantId ||
    challenge?.tenantId !== context.session.tenantId ||
    challenge.synthetic !== true ||
    !Number.isFinite(Date.parse(challenge.expiresAt)) ||
    !Number.isFinite(Date.parse(challenge.issuedAt)) ||
    !Number.isFinite(Date.parse(challenge.consumedAt ?? '')) ||
    Date.parse(challenge.expiresAt) <= Date.parse(at) ||
    Date.parse(challenge.issuedAt) > Date.parse(at) ||
    challenge.consumedAt === undefined ||
    Date.parse(challenge.consumedAt) > Date.parse(at)
  ) {
    throw new StaffJourneyError(
      'refused',
      'Fresh tenant-bound simulated identity verification required',
    );
  }
  return completeElevation(context.preAuth, context.elevation).governedPersonId;
}

/** Construct native identity/session/transaction bindings without driver or SDK types. */
export interface NativeStaffJourneyOptions {
  readonly pool: TenantPool;
  readonly tenantForSession: AuthSessionLoaderOptions['tenantForSession'];
  scenarioForSession(session: AuthSession): Promise<Omit<StaffJourneyContext, 'session'>>;
  blobStorage(tenantId: string): DurableBlobStorage;
  now(): string;
}

export function createNativeStaffJourneyDependencies(
  options: NativeStaffJourneyOptions,
): StaffJourneyDependencies {
  const runner = createTenantTransactionRunner(options.pool);
  const loadSession = createAuthSessionLoader({
    transaction: runner.transaction,
    tenantForSession: options.tenantForSession,
    now: options.now,
  });
  return {
    async resolveSession(sessionId) {
      const session = await loadSession(sessionId);
      return session ? { ...(await options.scenarioForSession(session)), session } : null;
    },
    transaction: runner.transaction,
    documents: { load: loadDocumentHistory, append: appendDocumentHistory },
    blobStorage: (tenantId) => options.blobStorage(tenantId),
    persistence: { database: 'postgres', blobs: 'durable' },
    now: options.now,
  };
}

interface LoadedIntakeDocument {
  readonly history: DocumentHistory;
  readonly submission: PersistedIntakeSubmission;
  readonly consent: CollectionConsentEvent;
}

function expected(history: DocumentHistory | null) {
  return {
    eventIds: history?.events.map((event) => event.documentEventId) ?? [],
    versionEventIds: history?.versions.map((version) => version.versionEventId) ?? [],
  };
}

function projection(
  history: DocumentHistory,
  consent: CollectionConsentEvent,
): StaffDocumentResult {
  const state = history.state;
  if (!state) throw new StaffJourneyError('refused', 'Document receipt unavailable');
  const head = currentVersion(history.versions);
  return {
    documentId: history.documentId,
    status:
      head?.kind === 'esign-execution'
        ? 'signed'
        : state.status === 'filed'
          ? 'filed'
          : 'quarantined',
    version: head?.versionNo ?? 0,
    collectionConsent: consent.decision,
    signatureMode: 'synthetic-simulator',
  };
}

/** Real canonical module composition. Native repository operations own all writes. */
export function createStaffJourneyService(deps: StaffJourneyDependencies): StaffJourneyService {
  if (
    !deps?.resolveSession ||
    !deps.transaction ||
    !deps.documents?.load ||
    !deps.documents.append ||
    !deps.blobStorage ||
    deps.persistence.database !== 'postgres'
  ) {
    throw new StaffJourneyError(
      'dependency-unavailable',
      'Native session, tenant transaction, document history and async blob bindings required',
    );
  }

  async function authenticated(sessionId: string): Promise<StaffJourneyContext> {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200) {
      throw new StaffJourneyError('unauthorized', 'Staff session required');
    }
    const context = await deps.resolveSession(sessionId);
    const at = deps.now();
    const session = context?.session;
    if (
      !context ||
      !session ||
      session.sessionId !== sessionId ||
      session.principal !== 'staff' ||
      session.assurance !== 'aal2' ||
      session.status !== 'active' ||
      !session.staffAccountId ||
      session.synthetic !== true ||
      !Number.isFinite(Date.parse(at)) ||
      !Number.isFinite(Date.parse(session.lastActivityAt)) ||
      Date.parse(session.lastActivityAt) > Date.parse(at) ||
      evaluateIdle(session, { ...strictestSessionPolicy, role: 'staff', defaultsApplied: true }, at)
        .state === 'locked'
    ) {
      throw new StaffJourneyError('unauthorized', 'Active synthetic AAL2 staff session required');
    }
    if (
      context.grants.some(
        (grant) =>
          grant.tenantId !== session.tenantId ||
          grant.synthetic !== true ||
          grant.evidenceRefs.length === 0 ||
          !['simulated', 'scaffolded', 'disabled'].includes(grant.state),
      )
    ) {
      throw new StaffJourneyError('refused', 'Invalid synthetic scenario capability evidence');
    }
    return context;
  }

  async function run<T>(
    sessionId: string,
    operation: (ctx: StaffJourneyContext, exec: Queryable, at: string) => Promise<T>,
  ): Promise<T> {
    const ctx = await authenticated(sessionId);
    const at = deps.now();
    try {
      return await deps.transaction(ctx.session.tenantId, (exec) => operation(ctx, exec, at));
    } catch (error) {
      if (error instanceof CapabilityDeniedError) {
        await deps.transaction(ctx.session.tenantId, (exec) =>
          appendAuditRecord(
            exec,
            auditInputForAuthorityDecision(error.decision, {
              auditId: `deny-${randomUUID()}`,
              actorRef: ctx.session.personId,
              occurredAt: at,
            }),
          ),
        );
        // Only after the row commits. If it cannot, that error surfaces: not a definite refusal.
        throw new StaffJourneyError('refused', 'Capability denied');
      }
      throw error;
    }
  }

  async function load(
    ctx: StaffJourneyContext,
    exec: Queryable,
    request: StaffDocumentRequest,
  ): Promise<LoadedIntakeDocument> {
    documentId(request);
    // Both refs were generated together by this synthetic intake service. Only
    // native intake metadata establishes ownership; no app snapshot is persisted.
    const intakeRef = `intake-${request.documentId.slice('document-'.length)}`;
    const reader = new PracticeHubIntakeReadStore(exec, ctx.session.tenantId);
    const submission = await reader.loadSubmission(intakeRef);
    if (
      !submission ||
      !submission.synthetic ||
      submission.status === 'abandoned' ||
      !submission.workItemRef
    ) {
      throw new StaffJourneyError('not-found', 'Intake unavailable in this staff scope');
    }
    const task = await loadWorkItem(exec, submission.workItemRef);
    if (
      !task ||
      task.ownerRef !== ctx.session.personId ||
      task.subjectRef !== intakeRef ||
      task.origin !== 'admin'
    ) {
      throw new StaffJourneyError('not-found', 'Intake is not owned by this staff member');
    }
    const history = await deps.documents.load(exec, ctx.session.tenantId, request.documentId);
    if (
      !history ||
      !history.state ||
      history.tenantId !== ctx.session.tenantId ||
      history.documentId !== request.documentId ||
      history.events.some(
        (row) => row.tenantId !== ctx.session.tenantId || row.documentId !== request.documentId,
      ) ||
      history.versions.some(
        (row) => row.tenantId !== ctx.session.tenantId || row.documentId !== request.documentId,
      )
    ) {
      throw new StaffJourneyError('refused', 'Document history scope mismatch or missing receipt');
    }
    // The paired synthetic IDs are routing, not authority. Confirm the actual
    // persisted native attachment relation and content anchor before exposing it.
    const attached = await exec.query(
      `SELECT tenant_id,intake_ref,document_ref,blob_ref,content_hash
      FROM portal_intake.intake_attachment WHERE tenant_id=$1 AND intake_ref=$2 AND document_ref=$3`,
      [ctx.session.tenantId, intakeRef, request.documentId],
    );
    const attachment = attached.rows[0];
    if (
      attached.rows.length !== 1 ||
      !attachment ||
      attachment['tenant_id'] !== ctx.session.tenantId ||
      attachment['intake_ref'] !== intakeRef ||
      attachment['document_ref'] !== request.documentId ||
      attachment['blob_ref'] !== history.state?.blobRef ||
      attachment['content_hash'] !== history.state.contentHash
    ) {
      throw new StaffJourneyError('refused', 'Native intake attachment linkage mismatch');
    }
    const consentLog = await reader.loadCollectionConsentLog(intakeRef);
    const consent = consentLog.filter((event) => event.sourceEventId === undefined).at(-1);
    if (
      !consent ||
      consent.prospectRef !== submission.prospectRef ||
      collectionConsentEvidenceHash(consent) !== consent.evidenceHash
    ) {
      throw new StaffJourneyError('refused', 'Current persisted collection consent unavailable');
    }
    return { history, submission, consent };
  }

  function mayFile(ctx: StaffJourneyContext, loaded: LoadedIntakeDocument, at: string): string {
    if (loaded.consent.decision !== 'granted')
      throw new StaffJourneyError('refused', 'Current collection consent required');
    return verifiedPerson(ctx, at);
  }

  async function hydrate(ctx: StaffJourneyContext, history: DocumentHistory) {
    const state = history.state;
    if (!state) throw new StaffJourneyError('refused', 'Authoritative blob metadata unavailable');
    const known = [
      {
        ref: state.blobRef,
        contentHash: state.contentHash,
        contentBytes: state.contentBytes,
        mediaType: state.mediaType,
      },
      ...history.versions.map((version) => ({
        ref: version.blobRef,
        contentHash: version.contentHash,
        contentBytes: version.contentBytes,
        mediaType: version.mediaType,
      })),
    ];
    return openDurableBlobSession(deps.blobStorage(ctx.session.tenantId), known);
  }

  return {
    async status(sessionId) {
      const ctx = await authenticated(sessionId);
      let identity: StaffJourneyStatus['identity'] = 'withheld';
      try {
        verifiedPerson(ctx, deps.now());
        identity = 'verified';
      } catch {
        /* Withhold person identity. */
      }
      return {
        mode: 'synthetic-simulated',
        tenantId: ctx.session.tenantId,
        actorRef: ctx.session.personId,
        identity,
        persistence: { ...deps.persistence },
      };
    },

    async submit(sessionId, request) {
      requestKeys(request, [
        'requestId',
        'collectionConsent',
        'contactEmail',
        'urgency',
        'documentText',
      ]);
      if (
        typeof request.requestId !== 'string' ||
        !/^[a-z0-9-]{1,48}$/.test(request.requestId) ||
        typeof request.collectionConsent !== 'boolean' ||
        typeof request.contactEmail !== 'string' ||
        request.contactEmail.length > 200 ||
        !request.contactEmail.includes('@') ||
        !['routine', 'emergency'].includes(request.urgency) ||
        typeof request.documentText !== 'string' ||
        request.documentText.length === 0 ||
        Buffer.byteLength(request.documentText, 'utf8') > 65536
      ) {
        throw new StaffJourneyError('invalid-request', 'Invalid synthetic intake');
      }
      // Refused from the payload alone, so the same payload cannot have committed. A declined
      // intake receives no upload, so it needs no observed name.
      if (request.collectionConsent && observedNames(request.documentText).length === 0) {
        throw new StaffJourneyError('invalid-request', 'No attribute name observed in document');
      }
      return run(sessionId, async (ctx, exec, at) => {
        const suffix = hashContent(
          `${ctx.session.tenantId}|${ctx.session.personId}|${request.requestId}`,
        ).slice(0, 24);
        const intakeRef = `intake-${suffix}`;
        const docId = `document-${suffix}`;
        const reader = new PracticeHubIntakeReadStore(exec, ctx.session.tenantId);
        const prior = await reader.loadSubmission(intakeRef);
        const attemptStore = new PracticeHubIntakeAttemptAdapter(exec, ctx.session.tenantId);
        const attemptKey = `attempt-${suffix}`;
        const previousAttempt = await attemptStore.load(attemptKey);
        const submittedAt = prior?.submittedAt ?? at;
        const evidence = {
          intakeRef,
          prospectRef: `prospect-${suffix}`,
          decision: request.collectionConsent ? ('granted' as const) : ('declined' as const),
          quizVersion: syntheticPortalIntakeDefinition.version,
          noticeVersion: 'synthetic-v1',
          embeddingOrigin: 'synthetic-staff',
          occurredAt: submittedAt,
        };
        const consent: CollectionConsentEvent = {
          ...evidence,
          tenantId: ctx.session.tenantId,
          eventId: `consent-${suffix}`,
          purpose: 'quiz-collection',
          evidenceRef: `synthetic-consent:${suffix}`,
          evidenceHash: collectionConsentEvidenceHash(evidence),
          synthetic: true,
        };
        const intake = {
          tenantId: ctx.session.tenantId,
          intakeRef,
          prospectRef: evidence.prospectRef,
          definition: syntheticPortalIntakeDefinition,
          channel: 'staff-assisted' as const,
          embeddingOrigin: evidence.embeddingOrigin,
          explicitConsentControl: request.collectionConsent,
          collectionConsent: consent,
          fields: {
            'contact-email': request.contactEmail,
            'urgency-screen': request.urgency,
            location: 'synthetic-local',
          },
          healthAnswers: {},
          attemptKey,
          attachments: [
            {
              documentRef: docId,
              bytes: request.documentText,
              mediaType: 'text/plain',
              pageCount: 1,
            },
          ],
          responseDueAt: new Date(Date.parse(submittedAt) + 3600000)
            .toISOString()
            .replace('.000', ''),
          ownerRef: ctx.session.personId,
          occurredAt: submittedAt,
          synthetic: true as const,
        };
        if (prior) {
          const loaded = await load(ctx, exec, { documentId: docId });
          if (
            !previousAttempt ||
            previousAttempt.state !== 'complete' ||
            previousAttempt.inputHash !== hashContent(JSON.stringify(intake)) ||
            previousAttempt.workItemRef !== loaded.submission.workItemRef
          ) {
            throw new StaffJourneyError(
              'refused',
              'Intake retry changed input or incomplete native receipt',
            );
          }
          return {
            outcome: 'submitted',
            intakeRef,
            documentId: docId,
            workItemRef: loaded.submission.workItemRef as string,
          };
        }
        const existing = await deps.documents.load(exec, ctx.session.tenantId, docId);
        if (existing || previousAttempt)
          throw new StaffJourneyError(
            'refused',
            'Incomplete existing intake requires reconciliation',
          );
        const blobs = await openDurableBlobSession(deps.blobStorage(ctx.session.tenantId), []);
        let log: readonly DocumentEvent[] = [];
        const invocation = submitIntakeCommand.invoke(
          capabilityRegistryV1,
          ctx.grants,
          { tenantId: ctx.session.tenantId, scope: {} },
          {
            workItems: new PracticeHubWorkItemAdapter(exec),
            attempts: attemptStore,
            records: new PracticeHubIntakeRepository(exec),
            intake,
            uploads: {
              async receive(input) {
                const received = receiveDocument(blobs.store, [], {
                  documentEventId: `${docId}-received`,
                  tenantId: ctx.session.tenantId,
                  documentId: docId,
                  source: 'portal_upload',
                  bytes: input.bytes,
                  mediaType: input.mediaType,
                  pageCount: input.pageCount,
                  actorRef: input.actorRef,
                  occurredAt: input.occurredAt,
                  synthetic: true,
                });
                const blob = blobs.store.get(received.blobRef);
                if (blob.contentHash !== received.event.contentHash)
                  throw new StaffJourneyError('refused', 'Blob integrity mismatch');
                const observedAttributeNames = observedNames(input.bytes);
                log = appendDocumentEvent(received.log, {
                  documentEventId: `${docId}-quarantined`,
                  tenantId: ctx.session.tenantId,
                  documentId: docId,
                  eventType: 'quarantined',
                  actorRef: input.actorRef,
                  occurredAt: input.occurredAt,
                  quarantineReason: 'unknown-patient',
                  observedAttributeNames,
                  synthetic: true,
                }).log;
                return {
                  kind: 'quarantined',
                  documentRef: docId,
                  blobRef: received.blobRef,
                  contentHash: blob.contentHash,
                  observedAttributeNames,
                };
              },
            },
          },
        );
        const result = await invocation.result;
        if (result.outcome === 'declined') return { outcome: 'declined' };
        await deps.documents.append(exec, {
          tenantId: ctx.session.tenantId,
          documentId: docId,
          expected: expected(null),
          events: log,
          versions: [],
        });
        await appendAuditRecord(
          exec,
          auditInputForAuthorityDecision(invocation.decision, {
            auditId: `intake-${suffix}`,
            actorRef: ctx.session.personId,
            occurredAt: at,
          }),
        );
        // A successful object write/read-back is required before the callback may
        // return and the native tenant transaction may COMMIT. Failure rolls DB back.
        await blobs.persist();
        return {
          outcome: 'submitted',
          intakeRef,
          documentId: docId,
          workItemRef: result.record.workItemRef,
        };
      });
    },

    async document(sessionId, request) {
      requestKeys(request, ['documentId']);
      return run(sessionId, async (ctx, exec) => {
        const loaded = await load(ctx, exec, request);
        return projection(loaded.history, loaded.consent);
      });
    },

    async consent(sessionId, request) {
      requestKeys(request, ['documentId', 'granted']);
      if (typeof request.granted !== 'boolean')
        throw new StaffJourneyError('invalid-request', 'Consent control required');
      return run(sessionId, async (ctx, exec, at) => {
        const loaded = await load(ctx, exec, request);
        if ((loaded.consent.decision === 'granted') === request.granted)
          return projection(loaded.history, loaded.consent);
        // Native log ordering is (occurred_at,event_id). Never fabricate future
        // timestamps or allow a same-second random ID to reverse consent history.
        if (Date.parse(at) <= Date.parse(loaded.consent.occurredAt))
          throw new StaffJourneyError(
            'refused',
            'Clock must advance before recording a new consent decision',
          );
        const eventId = `consent-${randomUUID()}`;
        const prior = loaded.consent;
        const evidence = {
          intakeRef: prior.intakeRef,
          prospectRef: prior.prospectRef,
          decision: request.granted ? ('granted' as const) : ('declined' as const),
          quizVersion: prior.quizVersion,
          noticeVersion: prior.noticeVersion,
          embeddingOrigin: prior.embeddingOrigin,
          occurredAt: at,
        };
        const consent: CollectionConsentEvent = {
          ...evidence,
          eventId,
          tenantId: ctx.session.tenantId,
          purpose: 'quiz-collection',
          evidenceRef: `synthetic-consent:${eventId}`,
          evidenceHash: collectionConsentEvidenceHash(evidence),
          synthetic: true,
        };
        await new PracticeHubIntakeRepository(exec).appendCollectionConsent(consent);
        await appendAuditRecord(exec, {
          auditId: eventId,
          tenantId: ctx.session.tenantId,
          stream: 'consent-event',
          action: 'collection-consent-recorded',
          actorRef: ctx.session.personId,
          occurredAt: at,
          correlationRef: consent.eventId,
          synthetic: true,
        });
        return projection(loaded.history, consent);
      });
    },

    async file(sessionId, request) {
      requestKeys(request, ['documentId']);
      return run(sessionId, async (ctx, exec, at) => {
        const loaded = await load(ctx, exec, request);
        const { history } = loaded;
        const person = mayFile(ctx, loaded, at);
        const state = history.state;
        if (!state || state.status !== 'quarantined' || history.versions.length !== 0)
          throw new StaffJourneyError('refused', 'Only quarantined uploads can be filed');
        const invocation = fileDocumentCommand.invoke(
          capabilityRegistryV1,
          ctx.grants,
          { tenantId: ctx.session.tenantId, scope: {} },
          {
            log: history.events,
            event: {
              documentEventId: `${history.documentId}-filed`,
              tenantId: ctx.session.tenantId,
              documentId: history.documentId,
              eventType: 'filed',
              actorRef: ctx.session.personId,
              occurredAt: at,
              matchedPersonRef: person,
              evidenceRef: `synthetic-identity:${ctx.elevation.consumedChallenge?.challengeId}`,
              synthetic: true,
            },
          },
        );
        const auditInput = documentFiledAuditInput(
          invocation.result.event,
          'allow',
          invocation.result.log,
        );
        if (auditInput.detail['content-hash'] !== state.contentHash)
          throw new StaffJourneyError(
            'dependency-unavailable',
            'Authoritative receipt audit binding unavailable',
          );
        const blobs = await hydrate(ctx, history);
        const blob = blobs.store.get(state.blobRef);
        const version = {
          versionEventId: `${history.documentId}-original`,
          tenantId: ctx.session.tenantId,
          documentId: history.documentId,
          versionNo: 1,
          kind: 'original' as const,
          blobRef: state.blobRef,
          contentHash: blob.contentHash,
          contentBytes: blob.contentBytes,
          mediaType: blob.mediaType,
          actorRef: ctx.session.personId,
          occurredAt: at,
          synthetic: true as const,
        };
        // Validate with the same real domain primitive before repository persistence.
        appendDocumentVersion([], version);
        const next = await deps.documents.append(exec, {
          tenantId: ctx.session.tenantId,
          documentId: history.documentId,
          expected: expected(history),
          events: [invocation.result.event],
          versions: [version],
        });
        await linkAndPersistCollectionConsentToPerson(
          new PracticeHubIntakeRepository(exec),
          [loaded.consent],
          loaded.consent.eventId,
          `${history.documentId}-subject`,
          person,
          at,
        );
        await appendAuditRecord(
          exec,
          auditInputForAuthorityDecision(invocation.decision, {
            auditId: `${history.documentId}-filed-decision`,
            actorRef: ctx.session.personId,
            occurredAt: at,
            correlationRef: invocation.result.event.documentEventId,
          }),
        );
        await appendAuditRecord(exec, { ...auditInput, auditId: `${history.documentId}-filed` });
        await blobs.persist();
        return projection(next, loaded.consent);
      });
    },

    async sign(sessionId, request) {
      requestKeys(request, ['documentId', 'expectedVersion']);
      if (!Number.isInteger(request.expectedVersion) || request.expectedVersion < 1)
        throw new StaffJourneyError('invalid-request', 'Expected version required');
      return run(sessionId, async (ctx, exec, at) => {
        const loaded = await load(ctx, exec, request);
        const { history } = loaded;
        const person = mayFile(ctx, loaded, at);
        const head = currentVersion(history.versions);
        if (
          history.state?.status !== 'filed' ||
          !head ||
          head.versionNo !== request.expectedVersion ||
          head.kind === 'esign-execution'
        )
          throw new StaffJourneyError(
            'refused',
            'File first and sign the current unsigned version',
          );
        requireCapability(
          capabilityRegistryV1,
          ctx.grants,
          { tenantId: ctx.session.tenantId, scope: {} },
          'documents.records',
          { minimumState: 'simulated' },
        );
        if (!history.state.matchedPersonRef || history.state.matchedPersonRef !== person)
          throw new StaffJourneyError('refused', 'Verified person must match the filed subject');
        const blobs = await hydrate(ctx, history);
        const blob = blobs.store.get(head.blobRef);
        if (blob.contentHash !== head.contentHash)
          throw new StaffJourneyError('refused', 'Signed content anchor mismatch');
        const versionNo = head.versionNo + 1;
        const signature = createEsignStub('signed').request({
          requestId: `${history.documentId}-sign-v${versionNo}`,
          tenantId: ctx.session.tenantId,
          documentId: history.documentId,
          versionNo,
          contentHash: head.contentHash,
          signerRefs: [person],
          method: 'click-to-sign',
          synthetic: true,
        });
        if (
          signature.status !== 'signed' ||
          signature.versionNo !== versionNo ||
          signature.tenantId !== ctx.session.tenantId ||
          signature.documentId !== history.documentId
        )
          throw new StaffJourneyError('refused', 'Signature evidence does not bind execution');
        const version = {
          versionEventId: `${history.documentId}-signed`,
          tenantId: ctx.session.tenantId,
          documentId: history.documentId,
          versionNo,
          kind: 'esign-execution' as const,
          supersedesVersionNo: head.versionNo,
          blobRef: head.blobRef,
          contentHash: head.contentHash,
          contentBytes: head.contentBytes,
          mediaType: head.mediaType,
          signature,
          actorRef: ctx.session.personId,
          occurredAt: at,
          synthetic: true as const,
        };
        const invocation = amendDocumentCommand.invoke(
          capabilityRegistryV1,
          ctx.grants,
          { tenantId: ctx.session.tenantId, scope: {} },
          { versions: history.versions, version },
        );
        const next = await deps.documents.append(exec, {
          tenantId: ctx.session.tenantId,
          documentId: history.documentId,
          expected: expected(history),
          events: [],
          versions: [invocation.result.version],
        });
        await appendAuditRecord(
          exec,
          auditInputForAuthorityDecision(invocation.decision, {
            auditId: `${history.documentId}-signed`,
            actorRef: ctx.session.personId,
            occurredAt: at,
            correlationRef: signature.requestId,
          }),
        );
        await blobs.persist();
        return projection(next, loaded.consent);
      });
    },

    async queue(sessionId) {
      return run(sessionId, (ctx, exec, at) =>
        buildWorklist(exec, { nowIso: at, ownerRef: ctx.session.personId }),
      );
    },
    async audit(sessionId) {
      return run(sessionId, async (ctx, exec) => {
        const result = await exec.query(
          `SELECT audit_id,action,decision,subject_ref,entry_hash FROM audit_evidence.audit_event WHERE tenant_id=$1 AND actor_ref=$2 ORDER BY occurred_at,chain_seq`,
          [ctx.session.tenantId, ctx.session.personId],
        );
        return result.rows.map((row) => ({
          auditId: String(row['audit_id']),
          action: String(row['action']),
          decision: row['decision'] === null ? null : String(row['decision']),
          subjectRef: row['subject_ref'] === null ? null : String(row['subject_ref']),
          entryHash: String(row['entry_hash']),
        }));
      });
    },
  };
}

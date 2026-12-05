// Telehealth visit service for the staff app (TELEHEALTH-SERVE). Loaded only by dynamic import()
// from staff-main when the optional telehealth block is present.
//
// One tenant transaction per request (createTenantTransactionRunner: restricted role, RLS, tenant
// bound). On that one Queryable the request builds the store, audit, work-item and event ports, so
// a failed audit rolls the visit change back. Video, location, licensure, consent, contact,
// clinical, policy and scheduling come from the module's synthetic ports, built once per process.
// Media-starting paths run only through the capability-checked command handlers.
import { createHash, randomUUID } from 'node:crypto';

import { auditInputForAuthorityDecision } from '../../../modules/audit-evidence/src/audit.js';
import { appendAuditRecord, type Queryable } from '../../../modules/events/src/store.js';
import { createAuthSessionLoader } from '../../../modules/identity/src/auth-session-store.js';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';
import {
  CapabilityDeniedError,
  type CapabilityGrant,
} from '../../../modules/platform-core/src/capability.js';
import {
  EventsTelehealthAuditPort,
  EventsTelehealthWorkItemPort,
  GatedTelehealthActions,
  OutboxTelehealthEventPort,
  PgTelehealthStore,
  TelehealthError,
  VisitWorkflow,
  rejoinTelehealthVideoCommand,
  resumeTelehealthOnPhoneCommand,
  startTelehealthVisitCommand,
  type MediaSessionOpener,
  type TelehealthVisit,
  type VisitWorkflowDeps,
} from '../../../modules/telehealth/src/index.js';
import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import type {
  TelehealthAction,
  TelehealthActionInput,
  TelehealthRouteService,
  TelehealthVisitView,
} from './telehealth-http.js';

/** The shape `createSyntheticTelehealthPorts` returns (WP-048-SYNTH-PORTS, DL6). */
export interface SyntheticTelehealthPorts {
  /** Everything the workflow needs except the four per-request, per-transaction ports. */
  readonly deps: Omit<VisitWorkflowDeps, 'store' | 'audit' | 'workItems' | 'events'>;
  /** Over the same video double that `deps.observation` reads. */
  readonly opener: MediaSessionOpener;
  readonly simulate: {
    dropMedia(visit: { readonly tenantId: string; readonly visitId: string }, at: string): unknown;
    /** The synthetic clinical port's current encounter version (one counter per process). */
    encounterVersion(): number;
  };
}

export interface TelehealthHostOptions {
  readonly pool: TenantPool;
  readonly tenantId: string;
  /** The staff session selected by the launcher; the only session these routes act as. */
  readonly staffSessionId: string;
  readonly ports: SyntheticTelehealthPorts;
  readonly now: () => string;
}

interface Request {
  readonly exec: Queryable;
  readonly workflow: VisitWorkflow;
  readonly gated: GatedTelehealthActions;
  readonly actorRef: string;
  readonly grants: readonly CapabilityGrant[];
}

const capabilityContext = (tenantId: string) => ({ tenantId, scope: {} });

/** A refusal that commits (for example queued outreach): answered 409 with the visit. */
interface CommittedRefusal {
  readonly visit: TelehealthVisit;
  readonly refused: { readonly code: string; readonly workItemRef: string };
}

export function createTelehealthRouteService(
  options: TelehealthHostOptions,
): TelehealthRouteService {
  const { pool, tenantId, staffSessionId, ports, now } = options;
  if (!tenantId.endsWith('-synthetic')) throw new Error('Telehealth routes are synthetic only.');
  const runner = createTenantTransactionRunner(pool);

  async function open(exec: Queryable): Promise<Request> {
    const session = await createAuthSessionLoader({
      tenantForSession: () => tenantId,
      now,
      transaction: (_tenant, read) => read(exec),
    })(staffSessionId);
    if (!session || session.principal !== 'staff' || !session.synthetic)
      throw new TelehealthError('NOT_SYNTHETIC', 'a synthetic staff session is required');
    const store = new PgTelehealthStore(exec);
    const workflow = new VisitWorkflow({
      ...ports.deps,
      store,
      audit: new EventsTelehealthAuditPort(exec),
      workItems: new EventsTelehealthWorkItemPort(exec),
      events: new OutboxTelehealthEventPort(exec),
    });
    const gated = new GatedTelehealthActions(workflow, ports.opener, {
      store,
      location: ports.deps.location,
      clock: ports.deps.clock,
    });
    const grants = await exec.query(
      `SELECT tenant_id AS "tenantId", capability_id AS "capabilityId", scope, state,
              since_event_id AS "sinceEventId", evidence_refs AS "evidenceRefs",
              rollback_ref AS "rollbackRef", synthetic
         FROM platform_core.capability_grant WHERE tenant_id = $1 AND scope_key = '(root)'`,
      [tenantId],
    );
    return {
      exec,
      workflow,
      gated,
      actorRef: 'synthetic-staff:' + session.personId,
      grants: grants.rows as unknown as CapabilityGrant[],
    };
  }

  async function viewOf(request: Request, visit: TelehealthVisit): Promise<TelehealthVisitView> {
    const legs = await new PgTelehealthStore(request.exec).listModalityLegs(
      tenantId,
      visit.visitId,
    );
    return {
      visitId: visit.visitId,
      state: visit.state,
      version: visit.version,
      modality: visit.modality,
      mediaGeneration: visit.mediaGeneration,
      legs: legs.map((leg) => ({
        modality: leg.modality,
        mediaGeneration: leg.mediaGeneration,
        endReason: leg.endReason,
      })),
    };
  }

  /** Refused capability: the request transaction rolled back, so record it in its own. */
  async function withCapabilityRecord<T>(
    work: (signedIn: (actorRef: string) => void) => Promise<T>,
  ): Promise<T> {
    let actor: string | undefined;
    try {
      return await work((actorRef) => {
        actor = actorRef;
      });
    } catch (error) {
      // Only a proven staff session is recorded; before that the refusal is not a decision.
      if (!(error instanceof CapabilityDeniedError) || actor === undefined) throw error;
      const actorRef = actor;
      const at = now();
      await runner.transaction(tenantId, (exec) =>
        appendAuditRecord(
          exec,
          auditInputForAuthorityDecision(error.decision, {
            auditId: 'deny-' + randomUUID(),
            actorRef,
            occurredAt: at,
          }),
        ),
      );
      throw error;
    }
  }

  async function act(
    request: Request,
    visitId: string,
    action: TelehealthAction,
    input: TelehealthActionInput,
  ): Promise<TelehealthVisit | CommittedRefusal> {
    const { workflow, gated, actorRef, grants } = request;
    const visit = await workflow.load(tenantId, visitId);
    // The workflow loads the visit itself; the caller's version is checked here, in the same
    // transaction, so a second tab or a retry with an old version is refused before any effect.
    if (visit.version !== input.expectedVersion)
      throw new TelehealthError('STALE_VERSION', `visit is at version ${String(visit.version)}`);
    const gatedInput = {
      tenantId,
      visitId,
      idempotencyKey: input.idempotencyKey,
      authorityEpoch: 1,
      capabilityVersion: 1,
      actorRef,
    };
    const invoke = <I, R>(
      command: {
        invoke: (
          registry: typeof capabilityRegistryV1,
          grants: readonly CapabilityGrant[],
          context: ReturnType<typeof capabilityContext>,
          input: I,
        ) => { result: R };
      },
      commandInput: I,
    ) =>
      command.invoke(capabilityRegistryV1, grants, capabilityContext(tenantId), commandInput)
        .result;
    switch (action) {
      case 'confirm-location': {
        const { visit: next } = await workflow.confirmVisitStartLocation(
          tenantId,
          visitId,
          {
            // Capture ids are short lower-case refs; any idempotency key maps to one.
            captureId:
              'capture-' +
              createHash('sha256').update(input.idempotencyKey).digest('hex').slice(0, 32),
            stateCode: input.stateCode ?? null,
            // Staff recording what the patient says; other sources are screened out as malformed.
            source: 'verbal-confirmation',
            capturedAt: now(),
          },
          actorRef,
        );
        return next;
      }
      case 'start':
        return invoke(startTelehealthVisitCommand, {
          actions: gated,
          start: { ...gatedInput, patientAgreementRef: 'synthetic-agreement-video' },
        });
      case 'media-failure':
        await ports.simulate.dropMedia({ tenantId, visitId }, now());
        return (await workflow.syncMedia(tenantId, visitId, actorRef)).visit;
      case 'resume-phone': {
        const offer = await workflow.offerFallback(tenantId, visitId);
        // No verified phone: nothing resumes. The outreach work item commits; the caller gets 409.
        if (offer.kind !== 'phone')
          return {
            visit: await workflow.load(tenantId, visitId),
            refused: { code: 'manual-outreach', workItemRef: offer.workItemRef },
          };
        return invoke(resumeTelehealthOnPhoneCommand, {
          actions: gated,
          resume: {
            tenantId,
            visitId,
            actorRef,
            patientAgreementRef: 'synthetic-agreement-phone',
            clinicianApprovalRef: 'synthetic-clinician-approval-phone',
            contactRef: offer.contactRef,
          },
        });
      }
      case 'rejoin':
        return invoke(rejoinTelehealthVideoCommand, {
          actions: gated,
          rejoin: {
            ...gatedInput,
            patientAgreementRef: 'synthetic-agreement-video',
            bothPartiesAvailableRef: 'synthetic-both-parties-available',
          },
        });
      case 'fail': {
        if (visit.state === 'paused-media-failure')
          await workflow.requireDisposition(
            tenantId,
            visitId,
            'synthetic-all-paths-failed',
            actorRef,
          );
        return workflow.recordFailed(tenantId, visitId, {
          expectedEncounterVersion: ports.simulate.encounterVersion(),
          reasonRef: 'synthetic-all-paths-failed',
          actorRef,
        });
      }
    }
  }

  return {
    view: (sessionId, visitId) => {
      if (sessionId !== staffSessionId) throw new TelehealthError('NOT_FOUND', 'unknown session');
      return runner.transaction(tenantId, async (exec) => {
        const request = await open(exec);
        return viewOf(request, await request.workflow.load(tenantId, visitId));
      });
    },
    act: (sessionId, visitId, action, input) => {
      if (sessionId !== staffSessionId) throw new TelehealthError('NOT_FOUND', 'unknown session');
      return withCapabilityRecord((signedIn) =>
        runner.transaction(tenantId, async (exec) => {
          const request = await open(exec);
          signedIn(request.actorRef);
          const outcome = await act(request, visitId, action, input);
          return 'refused' in outcome
            ? { ...(await viewOf(request, outcome.visit)), refused: outcome.refused }
            : viewOf(request, outcome);
        }),
      );
    },
  };
}

import { randomUUID } from 'node:crypto';
import { appendAuditRecord, type Queryable } from '../../../modules/events/src/store.js';
import {
  buildActivationConsoleSnapshotV1,
  type ActivationConsoleTransitionRequestV1,
  type ActivationConsoleTransitionResultV1,
} from '../../../modules/platform-core/src/activation-console-read-model.js';
import {
  prepareActivationConsoleTransitionV1,
  type ActivationConsolePreparationInputV1,
} from '../../../modules/platform-core/src/activation-console-request-preparation.js';
import {
  canonicalScopeKey,
  CapabilityDeniedError,
  CapabilityTransitionDeniedError,
  type CapabilityTransitionEvent,
  type CapabilityTransitionRequest,
} from '../../../modules/platform-core/src/capability.js';
import { capabilityTransitionCommand } from '../../../modules/platform-core/src/commands/capability-transition.command.js';

/** "Off" for the bound capability: one step back from `simulated`, where its commands refuse. */
const offState = 'scaffolded';

/** Supplied by the admin host from trusted records, never decoded from the browser request. */
export interface SyntheticAdminBinding extends ActivationConsolePreparationInputV1 {
  readonly role: 'synthetic-activation-admin';
}

/** Authenticate the separate admin session on every call. Read/lock current grants and
 * proof validity in this tenant transaction and hold them stable until commit. Resolve
 * only after commit; any exception rolls the transaction back. */
export interface SyntheticAdminTransactions {
  run<T>(
    session: string,
    operation: (binding: SyntheticAdminBinding, tx: Queryable) => Promise<T>,
  ): Promise<T>;
}

function assertBinding(binding: SyntheticAdminBinding, tenantId: string) {
  if (
    binding.role !== 'synthetic-activation-admin' ||
    !tenantId ||
    binding.bound.tenantId !== tenantId ||
    binding.context.tenantId !== tenantId ||
    binding.bound.targetState !== 'simulated' ||
    binding.grants.some((g) => g.tenantId !== tenantId || g.synthetic !== true)
  ) {
    throw new Error('Synthetic activation administrator binding refused.');
  }
}

/** Whole-second UTC, the only instant format the audit store accepts. */
function wholeSecondNow(): string {
  return new Date().toISOString().slice(0, 19) + 'Z';
}

export function createSyntheticActivationConsole(
  transactions: SyntheticAdminTransactions,
  now: () => string = wholeSecondNow,
) {
  return {
    loadSnapshot(session: string, tenantId: string) {
      return transactions.run(session, async (binding) => {
        assertBinding(binding, tenantId);
        const { bound, registry, grants, context } = binding;
        const preview = prepareActivationConsoleTransitionV1(binding);
        const snapshot = buildActivationConsoleSnapshotV1(registry, grants, context, {
          tenantId,
          scope: bound.scope,
          initiatorRef: bound.initiatorRef,
          proofs: preview.status === 'prepared' ? { [bound.capabilityId]: preview.request } : {},
        });
        // This dedicated console offers only its server-assigned simulated transition.
        return {
          ...snapshot,
          modules: snapshot.modules.map((row) => ({
            ...row,
            allowedTransitions: row.allowedTransitions
              .filter(
                (t) =>
                  row.moduleId === bound.capabilityId &&
                  (t.targetState === bound.targetState ||
                    // Switching off is offered only while the capability is on.
                    (t.targetState === offState && row.currentState === bound.targetState)),
              )
              .map((t) =>
                t.targetState === offState
                  ? t
                  : {
                      ...t,
                      permitted:
                        t.permitted &&
                        preview.status === 'prepared' &&
                        row.currentState === 'scaffolded',
                      reasons:
                        preview.status === 'refused'
                          ? preview.reasons.map((r) => r.code)
                          : t.reasons,
                    },
              ),
          })),
        };
      });
    },

    requestTransition(
      session: string,
      dto: ActivationConsoleTransitionRequestV1,
    ): Promise<ActivationConsoleTransitionResultV1> {
      return transactions.run<ActivationConsoleTransitionResultV1>(session, async (binding, tx) => {
        assertBinding(binding, dto.tenantId);
        const { bound, registry, grants, context } = binding;
        // Every refusal the administrator receives leaves one authority-decision row, written in
        // this transaction and committed with it. It names the capability and the refusal codes,
        // never the proofs that were offered.
        const refuse = async (
          reasons: readonly string[],
        ): Promise<ActivationConsoleTransitionResultV1> => {
          const grant = grants.find(
            (g) => g.capabilityId === bound.capabilityId && canonicalScopeKey(g.scope) === '(root)',
          );
          await appendAuditRecord(tx, {
            auditId: 'activation-refused-' + randomUUID(),
            tenantId: bound.tenantId,
            stream: 'authority-decision',
            action: 'capability-transition-refused',
            actorRef: bound.initiatorRef,
            decision: 'deny',
            detail: {
              capability_id: bound.capabilityId,
              grant_state: grant?.state ?? 'unknown',
              checkpoint: 'activation-console-transition',
              to_state: dto.targetState === offState ? offState : bound.targetState,
              refusal_codes: reasons.join('.'),
            },
            occurredAt: now(),
            synthetic: true,
          });
          return { status: 'refused', reasons: [...reasons] };
        };
        if (
          dto.moduleId !== bound.capabilityId ||
          (dto.targetState !== bound.targetState && dto.targetState !== offState)
        )
          return refuse(['target-mismatch']);
        let request: CapabilityTransitionRequest;
        if (dto.targetState === offState) {
          // Switching off is the rollback of the bound transition. It needs no approval or
          // evidence, so any IDs the browser sent are ignored. The grant keeps the evidence it
          // was switched on with; the registry command still checks authority and adjacency.
          const grant = grants.find(
            (g) => g.capabilityId === bound.capabilityId && canonicalScopeKey(g.scope) === '(root)',
          );
          if (grant?.state !== bound.targetState) return refuse(['stale-from-state']);
          request = {
            tenantId: bound.tenantId,
            capabilityId: bound.capabilityId,
            scope: { ...bound.scope },
            fromState: bound.targetState,
            toState: offState,
            initiatorRef: bound.initiatorRef,
            approvals: [],
            evidenceRefs: [...grant.evidenceRefs],
            rollbackRef: grant.rollbackRef,
          };
        } else {
          const prepared = prepareActivationConsoleTransitionV1({
            ...binding,
            requested: {
              evidenceIds: dto.evidenceIds,
              approvalIds: dto.approvalIds,
            },
          });
          if (prepared.status === 'refused') return refuse(prepared.reasons.map((r) => r.code));
          request = prepared.request;
          if (request.fromState !== 'scaffolded') return refuse(['stale-from-state']);
        }
        let event: CapabilityTransitionEvent;
        try {
          event = capabilityTransitionCommand.invoke(registry, grants, context, {
            registry,
            grants,
            request,
            eventId: randomUUID(),
          }).result;
        } catch (error) {
          // The switch-on path was already checked by its preparation, so only switch-off refusals
          // arrive here. Anything else is not a decision and rolls the transaction back.
          if (error instanceof CapabilityDeniedError) return refuse(['command-authority']);
          if (error instanceof CapabilityTransitionDeniedError)
            return refuse(error.evaluation.denials.map((denial) => denial.code));
          throw error;
        }
        const key = canonicalScopeKey(event.scope);
        const inserted = await tx.query(
          `INSERT INTO platform_core.capability_event
          (event_id, tenant_id, capability_id, scope, scope_key, from_state, to_state, initiator_ref,
           approvals, evidence_refs, rollback_ref, review_ref, target_capability_id, reason, synthetic)
          VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,true)`,
          [
            event.eventId,
            event.tenantId,
            event.capabilityId,
            JSON.stringify(event.scope),
            key,
            event.fromState,
            event.toState,
            event.initiatorRef,
            JSON.stringify(event.approvals),
            JSON.stringify(event.evidenceRefs),
            event.rollbackRef,
            event.reviewRef ?? null,
            event.targetCapabilityId ?? null,
            event.reason ?? null,
          ],
        );
        if (inserted.rowCount !== 1)
          throw new Error('Transition event was not appended; roll back activation.');
        const updated = await tx.query(
          `UPDATE platform_core.capability_grant
          SET state=$1, since_event_id=$2, evidence_refs=$3::jsonb, rollback_ref=$4
          WHERE tenant_id=$5 AND capability_id=$6 AND scope_key=$7 AND scope=$8::jsonb AND state=$9 AND synthetic=true`,
          [
            event.toState,
            event.eventId,
            JSON.stringify(event.evidenceRefs),
            event.rollbackRef,
            event.tenantId,
            event.capabilityId,
            key,
            JSON.stringify(event.scope),
            event.fromState,
          ],
        );
        if (updated.rowCount !== 1) throw new Error('Scoped grant changed; roll back activation.');
        // Same transaction as the event and the grant: all three commit or none does.
        await appendAuditRecord(tx, {
          auditId: 'capability-transition-' + event.eventId,
          tenantId: event.tenantId,
          stream: 'capability-transition',
          action: 'capability-transition-recorded',
          actorRef: event.initiatorRef,
          correlationRef: event.eventId,
          detail: {
            capability_id: event.capabilityId,
            from_state: event.fromState,
            to_state: event.toState,
          },
          occurredAt: now(),
          synthetic: true,
        });
        return { status: 'accepted', reasons: [] };
      });
    },
  };
}

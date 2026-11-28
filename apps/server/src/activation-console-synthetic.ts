import { randomUUID } from 'node:crypto';
import type { Queryable } from '../../../modules/events/src/store.js';
import {
  buildActivationConsoleSnapshotV1,
  type ActivationConsoleTransitionRequestV1,
  type ActivationConsoleTransitionResultV1,
} from '../../../modules/platform-core/src/activation-console-read-model.js';
import {
  prepareActivationConsoleTransitionV1,
  type ActivationConsolePreparationInputV1,
} from '../../../modules/platform-core/src/activation-console-request-preparation.js';
import { canonicalScopeKey } from '../../../modules/platform-core/src/capability.js';
import { capabilityTransitionCommand } from '../../../modules/platform-core/src/commands/capability-transition.command.js';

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

export function createSyntheticActivationConsole(transactions: SyntheticAdminTransactions) {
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
                (t) => row.moduleId === bound.capabilityId && t.targetState === bound.targetState,
              )
              .map((t) => ({
                ...t,
                permitted:
                  t.permitted && preview.status === 'prepared' && row.currentState === 'scaffolded',
                reasons:
                  preview.status === 'refused' ? preview.reasons.map((r) => r.code) : t.reasons,
              })),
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
        if (dto.moduleId !== bound.capabilityId || dto.targetState !== bound.targetState)
          return { status: 'refused', reasons: ['target-mismatch'] };
        const prepared = prepareActivationConsoleTransitionV1({
          ...binding,
          requested: {
            evidenceIds: dto.evidenceIds,
            approvalIds: dto.approvalIds,
          },
        });
        if (prepared.status === 'refused')
          return { status: 'refused', reasons: prepared.reasons.map((r) => r.code) };
        const request = prepared.request;
        if (request.fromState !== 'scaffolded')
          return { status: 'refused', reasons: ['stale-from-state'] };
        const { result: event } = capabilityTransitionCommand.invoke(registry, grants, context, {
          registry,
          grants,
          request,
          eventId: randomUUID(),
        });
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
        return { status: 'accepted', reasons: [] };
      });
    },
  };
}

/** Pure server-side preview. Prepared requests confer no execution authority. */
import {
  CapabilityDeniedError,
  canonicalScopeKey,
  evaluateCapabilityTransition,
  getCapabilityDefinition,
  requireCapability,
  type CapabilityContext,
  type CapabilityGrant,
  type CapabilityRegistry,
  type CapabilityTransitionDenial,
  type CapabilityTransitionRequest,
} from './capability.js';
import {
  selectActivationConsoleProofsV1,
  type ActivationProofBoundV1,
  type ActivationProofCatalogEntryV1,
  type ActivationProofRequestV1,
} from './activation-console-proof-selection.js';
import { capabilityTransitionCommand } from './commands/capability-transition.command.js';

export interface ActivationConsolePreparationInputV1 {
  readonly registry: CapabilityRegistry;
  readonly grants: readonly CapabilityGrant[];
  /** Server-bound authorization scope, independent of the transition target. */
  readonly context: CapabilityContext;
  readonly bound: ActivationProofBoundV1;
  readonly requested: ActivationProofRequestV1;
  readonly catalog: readonly ActivationProofCatalogEntryV1[];
  /** Server-owned metadata only; never forward client authority claims. */
  readonly metadata?: Pick<
    CapabilityTransitionRequest,
    'rollbackRef' | 'reviewRef' | 'targetCapabilityId' | 'reason'
  >;
}

export type ActivationConsolePreparationV1 =
  | { readonly status: 'prepared'; readonly request: CapabilityTransitionRequest }
  | { readonly status: 'refused'; readonly reasons: readonly CapabilityTransitionDenial[] };

const refused = (code: string, message: string): ActivationConsolePreparationV1 => ({
  status: 'refused',
  reasons: [{ code, message }],
});

/**
 * Composes proof selection and canonical gates without invoking the command.
 * The host must authenticate these inputs and revalidate fresh state at execution.
 * FWD-WP077-AUTHORITATIVE-EXECUTION remains owned by INT.
 */
export function prepareActivationConsoleTransitionV1(
  input: ActivationConsolePreparationInputV1,
): ActivationConsolePreparationV1 {
  try {
    const selected = selectActivationConsoleProofsV1(input.bound, input.requested, input.catalog);
    if (selected.status === 'refused') {
      return {
        status: 'refused',
        reasons: selected.reasons.map((code) => ({ code, message: code })),
      };
    }
    const { registry, grants, context, bound, metadata } = input;
    if (
      !context.tenantId ||
      context.tenantId.trim() !== context.tenantId ||
      bound.tenantId !== context.tenantId
    ) {
      return refused('tenant-mismatch', 'Target tenant must match the non-empty server context.');
    }
    if (
      metadata !== undefined &&
      Object.values(metadata).some((value) => typeof value !== 'string' || !value.trim())
    ) {
      return refused('invalid-metadata', 'Server metadata must contain non-empty strings.');
    }
    requireCapability(registry, grants, context, capabilityTransitionCommand.capabilityId, {
      minimumState: capabilityTransitionCommand.minimumState,
    });
    getCapabilityDefinition(registry, bound.capabilityId, 'activation target');
    if (metadata?.targetCapabilityId !== undefined) {
      getCapabilityDefinition(registry, metadata.targetCapabilityId, 'activation metadata target');
    }
    const scope = { ...bound.scope };
    const key = canonicalScopeKey(scope);
    const fromState =
      grants.find(
        (grant) =>
          grant.tenantId === bound.tenantId &&
          grant.capabilityId === bound.capabilityId &&
          canonicalScopeKey(grant.scope) === key,
      )?.state ?? 'disabled';
    const request: CapabilityTransitionRequest = {
      tenantId: context.tenantId,
      capabilityId: bound.capabilityId,
      scope,
      fromState,
      toState: bound.targetState,
      initiatorRef: bound.initiatorRef,
      approvals: selected.approvals.map((approval) => ({ ...approval })),
      evidenceRefs: [...selected.evidenceRefs],
      ...(metadata?.rollbackRef !== undefined ? { rollbackRef: metadata.rollbackRef } : {}),
      ...(metadata?.reviewRef !== undefined ? { reviewRef: metadata.reviewRef } : {}),
      ...(metadata?.targetCapabilityId !== undefined
        ? { targetCapabilityId: metadata.targetCapabilityId }
        : {}),
      ...(metadata?.reason !== undefined ? { reason: metadata.reason } : {}),
    };
    const evaluation = evaluateCapabilityTransition(registry, grants, request);
    return evaluation.allowed
      ? { status: 'prepared', request }
      : { status: 'refused', reasons: evaluation.denials.map((denial) => ({ ...denial })) };
  } catch (error) {
    if (error instanceof CapabilityDeniedError) {
      return refused('command-authority', error.decision.reason);
    }
    return refused('invalid-input', 'Request preparation could not validate the server inputs.');
  }
}

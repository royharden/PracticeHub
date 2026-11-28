/**
 * WP-077 read-only activation projection. A moduleId is a registered capabilityId.
 * Inputs are authoritative registry/grant data and resolved proof metadata, never
 * client-supplied authority. `permitted` is a preview, not an execution grant:
 * the governed transition command must revalidate every request at execution.
 */
import {
  CapabilityDeniedError,
  CapabilityRegistryError,
  canonicalScopeKey,
  capabilityStates,
  evaluateCapabilityTransition,
  requireCapability,
  type CapabilityApproval,
  type CapabilityContext,
  type CapabilityGrant,
  type CapabilityId,
  type CapabilityRegistry,
  type CapabilityScope,
  type CapabilityTransitionDenial,
  type CapabilityTransitionRequest,
} from './capability.js';
import { capabilityTransitionCommand } from './commands/capability-transition.command.js';

export interface ActivationConsoleTransitionV1 {
  readonly targetState: string;
  readonly permitted: boolean;
  readonly reasons: readonly string[];
  readonly requiredApprovals: readonly string[];
  /** Includes gate receipts, rollback procedures, rehearsals and ceiling releases. */
  readonly requiredEvidence: readonly string[];
}

export interface ActivationConsoleModuleV1 {
  readonly moduleId: string;
  readonly currentState: string;
  readonly allowedTransitions: readonly ActivationConsoleTransitionV1[];
}

export interface ActivationConsoleSnapshotV1 {
  readonly tenantId: string;
  readonly modules: readonly ActivationConsoleModuleV1[];
}

/** Resolved server-side proof metadata for previewing a module's transitions. */
export interface ActivationConsoleProofsV1 {
  readonly approvals?: readonly CapabilityApproval[];
  readonly evidenceRefs?: readonly string[];
  readonly rollbackRef?: string;
  readonly reviewRef?: string;
  readonly targetCapabilityId?: CapabilityId;
}

export interface ActivationConsoleQueryV1 {
  /** Must match the bound server context; it cannot select a different tenant. */
  readonly tenantId: string;
  readonly initiatorRef: string;
  /** Target scope, distinct from the command's authorization context scope. */
  readonly scope?: CapabilityScope;
  readonly proofs?: Readonly<Partial<Record<CapabilityId, ActivationConsoleProofsV1>>>;
}

export interface ActivationConsoleTransitionRequestV1 {
  readonly tenantId: string;
  readonly moduleId: string;
  readonly targetState: string;
  readonly evidenceIds: readonly string[];
  readonly approvalIds: readonly string[];
}

export interface ActivationConsoleTransitionResultV1 {
  readonly status: 'accepted' | 'refused' | 'pending';
  readonly reasons: readonly string[];
}

/**
 * Integration port only: its server adapter binds tenant/scope, resolves IDs and
 * invokes the authoritative command. It must not turn these IDs into approvals
 * or trust a snapshot's preview as authority. The UI refreshes after acceptance.
 */
export interface ActivationConsoleTransitionPortV1 {
  requestTransition(
    request: ActivationConsoleTransitionRequestV1,
  ): Promise<ActivationConsoleTransitionResultV1>;
}

export class ActivationConsoleTenantMismatchError extends Error {
  public constructor() {
    super('activation console tenantId must match a non-empty bound tenant context');
    this.name = 'ActivationConsoleTenantMismatchError';
  }
}

const evidenceDenialCodes = new Set([
  'missing-evidence',
  'missing-rollback-ref',
  'missing-rollback-rehearsal',
]);

function commandRefusals(
  registry: CapabilityRegistry,
  grants: readonly CapabilityGrant[],
  context: CapabilityContext,
): readonly string[] {
  try {
    requireCapability(registry, grants, context, capabilityTransitionCommand.capabilityId, {
      minimumState: capabilityTransitionCommand.minimumState,
    });
    return [];
  } catch (error) {
    if (error instanceof CapabilityDeniedError || error instanceof CapabilityRegistryError) {
      return [`command-authority: ${error.message}`];
    }
    throw error;
  }
}

function messages(denials: readonly CapabilityTransitionDenial[]): readonly string[] {
  return denials.map(({ code, message }) => `${code}: ${message}`);
}

/**
 * Projects every existing state, including refused/non-adjacent targets. State
 * at the target scope uses the same exact-scope lookup as the transition gate;
 * an inherited broader grant is not mistaken for an already-created scoped row.
 * Requirements come from a proof-free evaluation of the same canonical gate,
 * so satisfied requirements remain visible without duplicating approval policy.
 */
export function buildActivationConsoleSnapshotV1(
  registry: CapabilityRegistry,
  grants: readonly CapabilityGrant[],
  context: CapabilityContext,
  query: ActivationConsoleQueryV1,
): ActivationConsoleSnapshotV1 {
  if (!context.tenantId || !query.tenantId || context.tenantId !== query.tenantId) {
    throw new ActivationConsoleTenantMismatchError();
  }
  const scope: CapabilityScope = { ...(query.scope ?? context.scope) };
  const scopeKey = canonicalScopeKey(scope);
  const commandReasons = commandRefusals(registry, grants, context);

  return {
    tenantId: context.tenantId,
    modules: [...registry.definitions]
      .sort((a, b) => a.capabilityId.localeCompare(b.capabilityId))
      .map((definition): ActivationConsoleModuleV1 => {
        const currentState =
          grants.find(
            (grant) =>
              grant.tenantId === context.tenantId &&
              grant.capabilityId === definition.capabilityId &&
              canonicalScopeKey(grant.scope) === scopeKey,
          )?.state ?? 'disabled';
        const proofs = query.proofs?.[definition.capabilityId];
        return {
          moduleId: definition.capabilityId,
          currentState,
          allowedTransitions: capabilityStates.map((targetState) => {
            const baseline: CapabilityTransitionRequest = {
              tenantId: context.tenantId,
              capabilityId: definition.capabilityId,
              scope,
              fromState: currentState,
              toState: targetState,
              initiatorRef: query.initiatorRef,
              approvals: [],
              evidenceRefs: [],
              ...(proofs?.targetCapabilityId !== undefined
                ? { targetCapabilityId: proofs.targetCapabilityId }
                : {}),
            };
            const evaluation = evaluateCapabilityTransition(registry, grants, {
              ...baseline,
              approvals: proofs?.approvals ?? [],
              evidenceRefs: proofs?.evidenceRefs ?? [],
              ...(proofs?.rollbackRef !== undefined ? { rollbackRef: proofs.rollbackRef } : {}),
              ...(proofs?.reviewRef !== undefined ? { reviewRef: proofs.reviewRef } : {}),
            });
            const requirements = evaluateCapabilityTransition(registry, grants, baseline);
            return {
              targetState,
              permitted: commandReasons.length === 0 && evaluation.allowed,
              reasons: [...commandReasons, ...messages(evaluation.denials)],
              requiredApprovals: messages(
                requirements.denials.filter(({ code }) => code === 'missing-approval'),
              ),
              requiredEvidence: messages(
                requirements.denials.filter(
                  ({ code }) => evidenceDenialCodes.has(code) || code.startsWith('ceiling:'),
                ),
              ),
            };
          }),
        };
      }),
  };
}

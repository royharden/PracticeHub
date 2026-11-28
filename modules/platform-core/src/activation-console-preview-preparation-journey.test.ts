import { describe, expect, it } from 'vitest';
import {
  ActivationConsoleTenantMismatchError,
  buildActivationConsoleSnapshotV1,
} from './activation-console-read-model.js';
import {
  prepareActivationConsoleTransitionV1 as prepare,
  type ActivationConsolePreparationInputV1 as Input,
} from './activation-console-request-preparation.js';
import { selectActivationConsoleProofsV1 as select } from './activation-console-proof-selection.js';
import { capabilityRegistryV1 } from './capability-definitions.js';
import type { CapabilityGrant, CapabilityScope, CapabilityState } from './capability.js';

// Original PKG08/PKG11 tuple only. Known length/metadata/catch/raw-denial
// findings remain open; these ordinary synthetic journeys do not close them.
const tenant = 'northwind-synthetic';
const targetScope = {
  payer: 'synthetic-payer',
  provider: 'synthetic-provider',
  transaction: 'x12-837',
  service: 'synthetic-service',
} as const;

function grant(
  capabilityId: CapabilityGrant['capabilityId'],
  state: CapabilityState,
  scope: CapabilityScope = {},
): CapabilityGrant {
  return {
    capabilityId,
    state,
    scope,
    tenantId: tenant,
    sinceEventId: null,
    evidenceRefs: [],
    rollbackRef: 'synthetic:rollback',
    synthetic: true,
  };
}

function fixture(): Input {
  const bound: Input['bound'] = {
    tenantId: tenant,
    capabilityId: 'rcm.rail-path',
    scope: targetScope,
    targetState: 'pilot',
    initiatorRef: 'synthetic-operator',
  };
  const target = {
    tenantId: tenant,
    capabilityId: bound.capabilityId,
    scope: { ...targetScope },
    targetState: bound.targetState,
  };
  return {
    registry: structuredClone(capabilityRegistryV1),
    grants: [
      grant('platform.capability-registry', 'simulated'),
      // A valid broader path comes first, but is not the exact target state.
      grant('rcm.rail-path', 'active', {
        payer: targetScope.payer,
        provider: targetScope.provider,
        transaction: targetScope.transaction,
      }),
      grant('rcm.rail-path', 'shadow', targetScope),
    ],
    context: { tenantId: tenant, scope: {} },
    bound,
    requested: { evidenceIds: ['gate-receipt'], approvalIds: ['independent-approval'] },
    catalog: [
      {
        ...target,
        id: 'independent-approval',
        validity: 'valid',
        payload: {
          kind: 'approval',
          approval: { approverRef: 'synthetic-reviewer', role: 'rcm-lead' },
        },
      },
      {
        ...target,
        id: 'gate-receipt',
        validity: 'valid',
        payload: { kind: 'evidence', evidenceRef: 'gate:synthetic-journey' },
      },
    ],
    metadata: { rollbackRef: 'synthetic:rollback', reviewRef: 'synthetic:review' },
  };
}

function preview(input: Input) {
  const selected = select(input.bound, input.requested, input.catalog);
  if (selected.status !== 'selected') throw new Error('fixture proof resolution refused');
  return buildActivationConsoleSnapshotV1(input.registry, input.grants, input.context, {
    tenantId: input.bound.tenantId,
    initiatorRef: input.bound.initiatorRef,
    scope: input.bound.scope,
    proofs: {
      [input.bound.capabilityId]: {
        approvals: selected.approvals,
        evidenceRefs: selected.evidenceRefs,
        ...input.metadata,
      },
    },
  });
}

function target(input: Input, snapshot = preview(input)) {
  const row = snapshot.modules.find((module) => module.moduleId === input.bound.capabilityId);
  if (!row) throw new Error('missing canonical registry target');
  const transition = row.allowedTransitions.find(
    (item) => item.targetState === input.bound.targetState,
  );
  if (!transition) throw new Error('missing target transition');
  return { row, transition };
}

function refusal(input: Input): readonly string[] {
  const result = prepare(input);
  expect(result.status).toBe('refused');
  expect(Object.keys(result).sort()).toEqual(['reasons', 'status']);
  return result.status === 'refused' ? result.reasons.map(({ code }) => code) : [];
}

function freeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

describe('original-tuple activation preview to fresh preparation journey', () => {
  it('previews and prepares exact copied proofs and fields without acceptance or input mutation', () => {
    const input = fixture();
    const before = structuredClone(input);
    freeze(input);
    const saved = preview(input);
    const { row, transition } = target(input, saved);
    expect(row.currentState).toBe('shadow');
    expect(transition.permitted).toBe(true);
    expect(transition.reasons).toEqual([]);
    // Satisfied requirements are still visible: nonempty is not a denial.
    expect(transition.requiredApprovals.join(' ')).toContain('missing-approval');
    expect(transition.requiredEvidence.join(' ')).toContain('missing-evidence');
    const result = prepare(input);
    expect(result.status).toBe('prepared');
    if (result.status !== 'prepared') throw new Error('expected prepared request');
    expect(result.request).toEqual({
      tenantId: tenant,
      capabilityId: 'rcm.rail-path',
      scope: targetScope,
      fromState: 'shadow',
      toState: 'pilot',
      initiatorRef: 'synthetic-operator',
      approvals: [{ approverRef: 'synthetic-reviewer', role: 'rcm-lead' }],
      evidenceRefs: ['gate:synthetic-journey'],
      rollbackRef: 'synthetic:rollback',
      reviewRef: 'synthetic:review',
    });
    expect(Object.keys(result).sort()).toEqual(['request', 'status']);
    expect(result.request).not.toHaveProperty('eventId');
    expect(result.request).not.toHaveProperty('accepted');
    expect(result.request).not.toHaveProperty('sinceEventId');
    expect(result.request.scope).not.toBe(input.bound.scope);
    expect(result.request.evidenceRefs).not.toBe(input.requested.evidenceIds);
    const approval = input.catalog.find((entry) => entry.payload.kind === 'approval');
    expect(result.request.approvals[0]).not.toBe(
      approval?.payload.kind === 'approval' ? approval.payload.approval : undefined,
    );
    expect(input).toEqual(before);
  });

  it.each(['gate-receipt', 'independent-approval'])(
    'refuses freshly missing selected proof %s despite the saved permitted preview',
    (id) => {
      const input = fixture();
      const saved = preview(input);
      expect(target(input, saved).transition.permitted).toBe(true);
      expect(
        refusal({ ...input, catalog: input.catalog.filter((entry) => entry.id !== id) }),
      ).toContain('unknown-id');
      expect(target(input, saved).transition.permitted).toBe(true);
    },
  );

  it.each([
    { tenantId: 'riverbend-synthetic' },
    { capabilityId: 'platform.bootstrap' as const },
    { targetState: 'active' as const },
    { scope: { ...targetScope, service: 'other-service' } },
  ])('refuses a freshly replaced proof with foreign binding %j', (difference) => {
    const input = fixture();
    const saved = preview(input);
    const changed = input.catalog.map((entry) =>
      entry.id === 'gate-receipt' ? { ...entry, ...difference } : entry,
    );
    expect(refusal({ ...input, catalog: changed })).toContain('target-mismatch');
    expect(target(input, saved).transition.permitted).toBe(true);
  });

  it('refuses freshly revoked proof without using the stale permitted snapshot', () => {
    const input = fixture();
    const saved = preview(input);
    expect(
      refusal({
        ...input,
        catalog: input.catalog.map((entry) =>
          entry.id === 'independent-approval' ? { ...entry, validity: 'revoked' } : entry,
        ),
      }),
    ).toContain('revoked-proof');
    expect(target(input, saved).transition.permitted).toBe(true);
  });

  it('rechecks command authorization and visibly refuses a fresh preview after its removal', () => {
    const input = fixture();
    const saved = preview(input);
    const current = {
      ...input,
      grants: input.grants.filter((item) => item.capabilityId !== 'platform.capability-registry'),
    };
    expect(refusal(current)).toContain('command-authority');
    expect(target(current).transition.permitted).toBe(false);
    expect(target(current).transition.reasons.join(' ')).toContain('command-authority');
    expect(target(input, saved).transition.permitted).toBe(true);
  });

  it('uses the same exact target state at both boundaries, independent of broader command scope', () => {
    const input = fixture();
    expect(input.context.scope).toEqual({});
    expect(target(input).row.currentState).toBe('shadow');
    const result = prepare(input);
    expect(result.status === 'prepared' && result.request.fromState).toBe('shadow');
    // Removing only the exact service row cannot inherit the broader active state.
    const current = {
      ...input,
      grants: input.grants.filter((item) => item.scope.service === undefined),
    };
    expect(target(current).row.currentState).toBe('disabled');
    expect(target(current).transition.reasons.join(' ')).toContain('illegal-transition');
    expect(refusal(current)).toContain('illegal-transition');
  });

  it('recomputes fromState after grants change rather than replaying the saved preview', () => {
    const input = fixture();
    const saved = preview(input);
    const current = {
      ...input,
      grants: input.grants.map((item) =>
        item.scope.service !== undefined ? { ...item, state: 'pilot' as const } : item,
      ),
    };
    expect(target(current).row.currentState).toBe('pilot');
    expect(refusal(current)).toContain('illegal-transition');
    expect(target(input, saved).row.currentState).toBe('shadow');
  });

  it.each(['riverbend-synthetic', ''])(
    'rejects foreign/empty bound context %j at both boundaries',
    (tenantId) => {
      const input = fixture();
      const current = { ...input, context: { ...input.context, tenantId } };
      expect(() => preview(current)).toThrow(ActivationConsoleTenantMismatchError);
      expect(refusal(current)).toContain('tenant-mismatch');
    },
  );

  it('keeps missing canonical proof requirements visible and refuses fresh empty selections', () => {
    const input = { ...fixture(), requested: { evidenceIds: [], approvalIds: [] } };
    const { transition } = target(input);
    expect(transition.permitted).toBe(false);
    expect(transition.requiredEvidence.length).toBeGreaterThan(0);
    expect(transition.requiredApprovals.length).toBeGreaterThan(0);
    expect(refusal(input)).toEqual(
      expect.arrayContaining(['missing-evidence', 'missing-approval']),
    );
  });
});

import { describe, expect, it } from 'vitest';

import {
  ActivationConsoleTenantMismatchError,
  buildActivationConsoleSnapshotV1,
  type ActivationConsoleModuleV1,
  type ActivationConsoleQueryV1,
  type ActivationConsoleSnapshotV1,
  type ActivationConsoleTransitionV1,
} from './activation-console-read-model.js';
import {
  applyEventToGrants,
  CapabilityTransitionDeniedError,
  foldCapabilityEvents,
  type CapabilityContext,
  type CapabilityGrant,
  type CapabilityTransitionRequest,
} from './capability.js';
import { capabilityRegistryV1, syntheticCapabilitySeedV1 } from './capability-definitions.js';
import { capabilityTransitionCommand } from './commands/capability-transition.command.js';

const tenantId = 'northwind-synthetic';
const otherTenantId = 'riverbend-synthetic';
const context: CapabilityContext = { tenantId, scope: {} };
const operator = 'activation-operator';
const proof = {
  evidenceRefs: ['gate:wp077', 'rollback-rehearsal:wp077'],
  approvals: [{ approverRef: 'activation-approver', role: 'architecture' }],
  rollbackRef: 'activation-rollback',
};

function seededGrants(): readonly CapabilityGrant[] {
  return foldCapabilityEvents(
    capabilityRegistryV1,
    syntheticCapabilitySeedV1.initialGrants,
    syntheticCapabilitySeedV1.events,
  );
}

function snapshot(
  grants: readonly CapabilityGrant[] = seededGrants(),
  query: Partial<ActivationConsoleQueryV1> = {},
  boundContext: CapabilityContext = context,
): ActivationConsoleSnapshotV1 {
  return buildActivationConsoleSnapshotV1(capabilityRegistryV1, grants, boundContext, {
    tenantId: boundContext.tenantId,
    initiatorRef: operator,
    ...query,
  });
}

function row(view: ActivationConsoleSnapshotV1, moduleId: string): ActivationConsoleModuleV1 {
  const found = view.modules.find((module) => module.moduleId === moduleId);
  if (!found) throw new Error('missing test module ' + moduleId);
  return found;
}

function transition(
  view: ActivationConsoleSnapshotV1,
  moduleId: string,
  targetState: string,
): ActivationConsoleTransitionV1 {
  const found = row(view, moduleId).allowedTransitions.find(
    (candidate) => candidate.targetState === targetState,
  );
  if (!found) throw new Error('missing test target ' + targetState);
  return found;
}

function bootstrapAt(target: 'shadow' | 'pilot'): readonly CapabilityGrant[] {
  let grants = seededGrants();
  for (const toState of ['shadow', 'pilot'] as const) {
    const request: CapabilityTransitionRequest = {
      tenantId,
      capabilityId: 'platform.bootstrap',
      scope: {},
      fromState: toState === 'shadow' ? 'simulated' : 'shadow',
      toState,
      initiatorRef: operator,
      ...proof,
    };
    const invocation = capabilityTransitionCommand.invoke(capabilityRegistryV1, grants, context, {
      registry: capabilityRegistryV1,
      grants,
      request,
      eventId: 'activation-test-' + toState,
    });
    grants = applyEventToGrants(grants, invocation.result);
    if (toState === target) break;
  }
  return grants;
}

function freezeDeep(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
  Object.freeze(value);
}

describe('activation console read model', () => {
  it('projects real seeded opposite tenant states without leaking grants', () => {
    const grants = seededGrants();
    const northwind = snapshot(grants);
    const riverbend = snapshot(grants, {}, { tenantId: otherTenantId, scope: {} });
    expect(northwind.tenantId).toBe(tenantId);
    expect(row(northwind, 'platform.bootstrap').currentState).toBe('simulated');
    expect(row(riverbend, 'platform.bootstrap').currentState).toBe('disabled');
    expect(row(riverbend, 'platform.bootstrap').allowedTransitions.every((x) => !x.permitted)).toBe(
      true,
    );
    expect(transition(riverbend, 'platform.bootstrap', 'scaffolded').reasons.join(' ')).toContain(
      'command-authority',
    );
    expect(JSON.stringify(northwind)).not.toContain(otherTenantId);
  });

  it.each([otherTenantId, ''])('refuses mismatched or absent requested tenant %j', (requested) => {
    expect(() => snapshot(seededGrants(), { tenantId: requested })).toThrow(
      ActivationConsoleTenantMismatchError,
    );
  });

  it('refuses an empty bound context even when the requested tenant is also empty', () => {
    expect(() => snapshot([], {}, { tenantId: '', scope: {} })).toThrow(
      ActivationConsoleTenantMismatchError,
    );
  });

  it('defaults an absent scoped grant to disabled and visibly refuses illegal jumps', () => {
    const grants = seededGrants().filter(
      (grant) => grant.tenantId !== tenantId || grant.capabilityId !== 'platform.bootstrap',
    );
    const view = snapshot(grants);
    expect(row(view, 'platform.bootstrap').currentState).toBe('disabled');
    const illegal = transition(view, 'platform.bootstrap', 'active');
    expect(illegal.permitted).toBe(false);
    expect(illegal.reasons.join(' ')).toContain('illegal-transition');
    const next = transition(view, 'platform.bootstrap', 'scaffolded');
    expect(next.requiredEvidence.join(' ')).toContain('gate-receipt');
    expect(next.requiredEvidence.join(' ')).toContain('rollback procedure');
  });

  it('composes an accepted preview with the real governed command, fold, and fresh-state refusal', () => {
    const grants = seededGrants();
    const query = { proofs: { 'platform.bootstrap': proof } };
    const before = snapshot(grants, query);
    expect(transition(before, 'platform.bootstrap', 'shadow').permitted).toBe(true);
    expect(transition(before, 'platform.bootstrap', 'shadow').requiredEvidence).not.toEqual([]);
    const request: CapabilityTransitionRequest = {
      tenantId,
      capabilityId: 'platform.bootstrap',
      scope: {},
      fromState: 'simulated',
      toState: 'shadow',
      initiatorRef: operator,
      ...proof,
    };
    const invocation = capabilityTransitionCommand.invoke(capabilityRegistryV1, grants, context, {
      registry: capabilityRegistryV1,
      grants,
      request,
      eventId: 'activation-normal-journey',
    });
    const refreshedGrants = applyEventToGrants(grants, invocation.result);
    expect(row(snapshot(refreshedGrants, query), 'platform.bootstrap').currentState).toBe('shadow');
    expect(row(before, 'platform.bootstrap').currentState).toBe('simulated');
    expect(() =>
      capabilityTransitionCommand.invoke(capabilityRegistryV1, refreshedGrants, context, {
        registry: capabilityRegistryV1,
        grants: refreshedGrants,
        request,
        eventId: 'activation-stale-request',
      }),
    ).toThrow(CapabilityTransitionDeniedError);
  });

  it('exposes missing independent approvals and real command refusal', () => {
    const grants = bootstrapAt('shadow');
    const incompleteProof = { evidenceRefs: ['gate:pilot'], rollbackRef: 'pilot-rollback' };
    const preview = transition(
      snapshot(grants, { proofs: { 'platform.bootstrap': incompleteProof } }),
      'platform.bootstrap',
      'pilot',
    );
    expect(preview.permitted).toBe(false);
    expect(preview.requiredApprovals.join(' ')).toContain('independent');
    expect(preview.reasons.join(' ')).toContain('missing-approval');
    expect(() =>
      capabilityTransitionCommand.invoke(capabilityRegistryV1, grants, context, {
        registry: capabilityRegistryV1,
        grants,
        eventId: 'activation-refusal-journey',
        request: {
          tenantId,
          capabilityId: 'platform.bootstrap',
          scope: {},
          fromState: 'shadow',
          toState: 'pilot',
          initiatorRef: operator,
          approvals: [],
          ...incompleteProof,
        },
      }),
    ).toThrow(CapabilityTransitionDeniedError);
  });

  it('retains rehearsal requirements even when proofs satisfy the active transition', () => {
    const grants = bootstrapAt('pilot');
    const missing = transition(
      snapshot(grants, {
        proofs: { 'platform.bootstrap': { ...proof, evidenceRefs: ['gate:activation'] } },
      }),
      'platform.bootstrap',
      'active',
    );
    expect(missing.permitted).toBe(false);
    expect(missing.reasons.join(' ')).toContain('missing-rollback-rehearsal');
    const ready = transition(
      snapshot(grants, { proofs: { 'platform.bootstrap': proof } }),
      'platform.bootstrap',
      'active',
    );
    expect(ready.permitted).toBe(true);
    expect(ready.requiredApprovals.join(' ')).toContain('independent');
    expect(ready.requiredEvidence.join(' ')).toContain('rehearsed-rollback');
  });

  it('surfaces invalid evidence and initiator self-approval without inventing authority', () => {
    const grants = bootstrapAt('shadow');
    const preview = transition(
      snapshot(grants, {
        proofs: {
          'platform.bootstrap': {
            evidenceRefs: ['not valid evidence'],
            rollbackRef: 'rollback',
            approvals: [{ approverRef: operator, role: 'architecture' }],
          },
        },
      }),
      'platform.bootstrap',
      'pilot',
    );
    expect(preview.permitted).toBe(false);
    expect(preview.reasons.join(' ')).toContain('invalid-evidence-ref');
    expect(preview.reasons.join(' ')).toContain('initiator-cannot-self-approve');
  });

  it('keeps rollback previews available without forward-only proofs', () => {
    const rollback = transition(snapshot(), 'platform.bootstrap', 'scaffolded');
    expect(rollback.permitted).toBe(true);
    expect(rollback.requiredApprovals).toEqual([]);
    expect(rollback.requiredEvidence).toEqual([]);
  });

  it('keeps the existing external-wait ceiling and release evidence visible', () => {
    const grants: readonly CapabilityGrant[] = [
      ...seededGrants().filter(
        (grant) => grant.tenantId !== tenantId || grant.capabilityId !== 'telehealth.media-session',
      ),
      {
        tenantId,
        capabilityId: 'telehealth.media-session',
        scope: {},
        state: 'simulated',
        sinceEventId: 'activation-media-simulated',
        evidenceRefs: ['gate:media'],
        rollbackRef: 'media-rollback',
        synthetic: true,
      },
    ];
    const blocked = transition(
      snapshot(grants, { proofs: { 'telehealth.media-session': proof } }),
      'telehealth.media-session',
      'shadow',
    );
    expect(blocked.permitted).toBe(false);
    expect(blocked.reasons.join(' ')).toContain('ceiling:EW-008');
    expect(blocked.requiredEvidence.join(' ')).toContain('ew-008-release:');
    const released = transition(
      snapshot(grants, {
        proofs: {
          'telehealth.media-session': {
            ...proof,
            evidenceRefs: [...proof.evidenceRefs, 'ew-008-release:synthetic'],
          },
        },
      }),
      'telehealth.media-session',
      'shadow',
    );
    expect(released.permitted).toBe(true);
    expect(released.requiredEvidence.join(' ')).toContain('ew-008-release:');
  });

  it('keeps target scope separate from registry authority and broader effective grants', () => {
    const grants = seededGrants().filter(
      (grant) => grant.tenantId !== tenantId || grant.capabilityId !== 'consent.operational',
    );
    const broad: CapabilityGrant = {
      tenantId,
      capabilityId: 'consent.operational',
      scope: {},
      state: 'shadow',
      sinceEventId: 'activation-broad-grant',
      evidenceRefs: ['gate:broad'],
      rollbackRef: 'rollback-broad',
      synthetic: true,
    };
    const scoped = snapshot([...grants, broad], {
      scope: { channel: 'sms' },
      proofs: { 'consent.operational': proof },
    });
    expect(row(scoped, 'consent.operational').currentState).toBe('disabled');
    expect(transition(scoped, 'consent.operational', 'scaffolded').permitted).toBe(true);
    expect(transition(scoped, 'platform.bootstrap', 'scaffolded').permitted).toBe(false);
    expect(transition(scoped, 'platform.bootstrap', 'scaffolded').reasons.join(' ')).toContain(
      'invalid-request',
    );
  });

  it('does not mutate registry, grants, context, or resolved proof inputs', () => {
    const registry = structuredClone(capabilityRegistryV1);
    const grants = structuredClone(seededGrants());
    const bound = structuredClone(context);
    const query: ActivationConsoleQueryV1 = {
      tenantId,
      initiatorRef: operator,
      proofs: { 'platform.bootstrap': structuredClone(proof) },
    };
    const input = { registry, grants, bound, query };
    const before = JSON.stringify(input);
    freezeDeep(input);
    const first = buildActivationConsoleSnapshotV1(registry, grants, bound, query);
    const second = buildActivationConsoleSnapshotV1(registry, grants, bound, query);
    expect(first).toEqual(second);
    expect(JSON.stringify(input)).toBe(before);
  });
});

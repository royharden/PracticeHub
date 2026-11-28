import { describe, expect, it } from 'vitest';
import { requestActivationConsoleActionV1 as request } from './activation-console-action-request.js';
import {
  prepareActivationConsoleTransitionV1 as prepare,
  type ActivationConsolePreparationInputV1 as Input,
  type ActivationConsolePreparationV1,
} from './activation-console-request-preparation.js';
import { type CapabilityGrant, type CapabilityState } from './capability.js';

const fixed = 'action-request-unreadable';

function grant(
  capabilityId: CapabilityGrant['capabilityId'],
  state: CapabilityState,
  scope: CapabilityGrant['scope'] = {},
): CapabilityGrant {
  return {
    capabilityId,
    state,
    scope,
    tenantId: 'synthetic-tenant',
    sinceEventId: null,
    evidenceRefs: [],
    rollbackRef: 'synthetic:rollback',
    synthetic: true,
  };
}

function fixture(
  state: CapabilityState = 'disabled',
  targetState: CapabilityState = 'scaffolded',
): Input {
  const bound: Input['bound'] = {
    tenantId: 'synthetic-tenant',
    capabilityId: 'synthetic.module',
    scope: { location: 'synthetic-location' },
    targetState,
    initiatorRef: 'synthetic-initiator',
  };
  const target = {
    tenantId: bound.tenantId,
    capabilityId: bound.capabilityId,
    scope: bound.scope,
    targetState: bound.targetState,
  };
  return {
    registry: {
      version: 1,
      definitions: [
        'synthetic.module',
        'platform.capability-registry',
        'synthetic.prerequisite',
      ].map((capabilityId) => ({
        capabilityId: capabilityId as CapabilityGrant['capabilityId'],
        ownerRole: 'synthetic-owner',
        dimensions: ['location'],
        description: 'Synthetic fixture',
      })),
      edges: [],
      ceilings: [],
      approvalPolicy: {
        version: 1,
        status: 'adjudicated',
        authorityApprovalMinimum: 1,
        rehearsedRollbackEvidencePrefix: 'synthetic:rehearsed/',
      },
    },
    grants: [
      grant('platform.capability-registry', 'simulated'),
      grant('synthetic.module', state, bound.scope),
    ],
    context: { tenantId: bound.tenantId, scope: {} },
    bound,
    requested: { evidenceIds: ['receipt'], approvalIds: ['approval'] },
    catalog: [
      {
        ...target,
        id: 'receipt',
        validity: 'valid',
        payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt' },
      },
      {
        ...target,
        id: 'approval',
        validity: 'valid',
        payload: {
          kind: 'approval',
          approval: { approverRef: 'synthetic-reviewer', role: 'synthetic-owner' },
        },
      },
    ],
    metadata: {
      rollbackRef: 'synthetic:rollback',
      reviewRef: 'synthetic:review',
      reason: 'synthetic preparation',
      targetCapabilityId: 'synthetic.prerequisite',
    },
  };
}

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

function expectFixed(value: unknown): void {
  const action = request(value as ActivationConsolePreparationV1);
  expect(action).toEqual({ status: 'not-staged', reasons: [{ code: fixed, message: fixed }] });
  expect(JSON.stringify(action)).not.toContain('do-not-leak');
  expect(action).not.toHaveProperty('request');
  expect(action).not.toHaveProperty('tenantId');
}

describe('activation action request from a prepared transition', () => {
  it('stages one real prepared transition as pending without mutating or aliasing it', () => {
    const input = fixture();
    const before = structuredClone(input);
    const prepared = prepare(input);
    expect(input).toEqual(before);
    expect(prepared.status).toBe('prepared');
    if (prepared.status !== 'prepared') throw new Error('expected prepared');
    const beforePrepared = structuredClone(prepared);
    const action = request(prepared);
    expect(prepared).toEqual(beforePrepared);
    expect(action).toEqual({
      status: 'pending',
      label: 'pending',
      tenantId: prepared.request.tenantId,
      request: prepared.request,
    });
    if (action.status !== 'pending') throw new Error('expected pending');
    expect(action.request).not.toBe(prepared.request);
    expect(action.request.scope).not.toBe(prepared.request.scope);
    expect(action.request.approvals).not.toBe(prepared.request.approvals);
    expect(prepared.request.approvals).toHaveLength(1);
    expect(action.request.approvals[0]).toEqual(prepared.request.approvals[0]);
    expect(action.request.approvals[0]).not.toBe(prepared.request.approvals[0]);
    expect(action.request.evidenceRefs).not.toBe(prepared.request.evidenceRefs);
    expect(action).not.toHaveProperty('accepted');
    expect(action).not.toHaveProperty('executed');
    expect(action).not.toHaveProperty('persisted');
    const frozen = structuredClone(prepared);
    freeze(frozen);
    expect(request(frozen)).toEqual(action);
    (prepared.request.evidenceRefs as string[]).push('mutated-evidence');
    (prepared.request as { tenantId: string }).tenantId = 'mutated-tenant';
    expect(action.tenantId).toBe('synthetic-tenant');
    expect(action.request.tenantId).toBe('synthetic-tenant');
    expect(action.request.evidenceRefs).toEqual(['synthetic:receipt']);
  });

  it('carries one real refusal as not-staged bounded reasons and no partial action', () => {
    const prepared = prepare(fixture('disabled', 'active'));
    expect(prepared.status).toBe('refused');
    if (prepared.status !== 'refused') throw new Error('expected refused');
    const before = structuredClone(prepared);
    const action = request(prepared);
    expect(prepared).toEqual(before);
    expect(action.status).toBe('not-staged');
    if (action.status !== 'not-staged') throw new Error('expected not-staged');
    expect(action.reasons.map((reason) => reason.code)).toContain('illegal-transition');
    expect(action.reasons).toEqual(prepared.reasons);
    expect(action.reasons).not.toBe(prepared.reasons);
    expect(action.reasons[0]).not.toBe(prepared.reasons[0]);
    expect(action).not.toHaveProperty('request');
    expect(action).not.toHaveProperty('tenantId');
    expect(action).not.toHaveProperty('label');
    const hidden = {
      status: 'refused' as const,
      tenantId: 'client-tenant',
      authority: 'client-authority',
      request: { tenantId: 'should-not-stage' },
      reasons: prepared.reasons,
    } as unknown as ActivationConsolePreparationV1;
    const dropped = request(hidden);
    expect(dropped).toEqual({ status: 'not-staged', reasons: prepared.reasons });
    expect(JSON.stringify(dropped)).not.toContain('should-not-stage');
    expect(JSON.stringify(dropped)).not.toContain('client-authority');
  });

  it('takes the tenant from the prepared request and ignores client tenant and authority', () => {
    const prepared = prepare(fixture());
    if (prepared.status !== 'prepared') throw new Error('expected prepared');
    const scope: Record<string, unknown> = Object.create({ authority: 'inherited-authority' });
    scope['location'] = prepared.request.scope.location;
    const source = {
      status: 'prepared',
      tenantId: 'client-tenant',
      authority: 'client-authority',
      request: {
        ...prepared.request,
        authority: 'request-authority',
        scope,
      },
    } as unknown as ActivationConsolePreparationV1;
    const action = request(source);
    expect(action.status).toBe('pending');
    if (action.status !== 'pending') throw new Error('expected pending');
    expect(action.tenantId).toBe(prepared.request.tenantId);
    expect(action.tenantId).not.toBe('client-tenant');
    expect(action.request).toEqual(prepared.request);
    expect(action.request).not.toHaveProperty('authority');
    const body = JSON.stringify(action);
    expect(body).not.toContain('client-tenant');
    expect(body).not.toContain('client-authority');
    expect(body).not.toContain('request-authority');
    expect(body).not.toContain('inherited-authority');
  });

  it('uses one fixed code for a throw or a malformed value and does not copy exception text', () => {
    expectFixed(null);
    expectFixed(undefined);
    expectFixed({});
    expectFixed({ status: 'prepared', secret: 'do-not-leak' });
    expectFixed({ status: 'accepted', request: { tenantId: 'synthetic-tenant' } });
    expectFixed(() => {
      throw new Error('do-not-leak');
    });
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'status', {
      get() {
        throw new Error('do-not-leak');
      },
    });
    expectFixed(hostile);
    expectFixed({
      status: 'refused',
      reasons: [
        { code: 'tenant-mismatch', message: 'kept' },
        { code: ' padded', message: 'do-not-leak' },
      ],
    });
    const mixed = request({
      status: 'refused',
      reasons: [
        { code: 'tenant-mismatch', message: 'kept' },
        { code: ' padded', message: 'do-not-leak' },
      ],
    } as unknown as ActivationConsolePreparationV1);
    expect(JSON.stringify(mixed)).not.toContain('tenant-mismatch');
    expect(JSON.stringify(mixed)).not.toContain('kept');
  });

  it('does not read an inherited status as a prepared action', () => {
    const prepared = prepare(fixture());
    if (prepared.status !== 'prepared') throw new Error('expected prepared');
    const inherited = Object.create({
      status: 'prepared',
      request: prepared.request,
    }) as ActivationConsolePreparationV1;
    expectFixed(inherited);
  });
});

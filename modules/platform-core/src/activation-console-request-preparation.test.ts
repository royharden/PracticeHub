import { describe, expect, it } from 'vitest';
import {
  prepareActivationConsoleTransitionV1 as prepare,
  type ActivationConsolePreparationInputV1 as Input,
} from './activation-console-request-preparation.js';
import { type CapabilityGrant, type CapabilityState } from './capability.js';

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
function codes(input: Input): readonly string[] {
  const result = prepare(input);
  expect(result.status).toBe('refused');
  expect(result).not.toHaveProperty('request');
  return result.status === 'refused' ? result.reasons.map((reason) => reason.code) : [];
}

describe('activation request preparation with real policy and selector', () => {
  it('prepares exact copied server fields without mutating inputs or minting an event', () => {
    const input = fixture();
    const before = structuredClone(input);
    const result = prepare(input);
    expect(input).toEqual(before);
    expect(result.status).toBe('prepared');
    if (result.status !== 'prepared') throw new Error('expected prepared');
    expect(result.request).toEqual({
      tenantId: input.context.tenantId,
      capabilityId: input.bound.capabilityId,
      scope: input.bound.scope,
      fromState: 'disabled',
      toState: 'scaffolded',
      initiatorRef: input.bound.initiatorRef,
      approvals: [{ approverRef: 'synthetic-reviewer', role: 'synthetic-owner' }],
      evidenceRefs: ['synthetic:receipt'],
      ...input.metadata,
    });
    expect(result.request.scope).not.toBe(input.bound.scope);
    expect(result.request.approvals[0]).not.toBe(
      input.catalog[1]?.payload.kind === 'approval' ? input.catalog[1].payload.approval : undefined,
    );
    expect(result.request).not.toHaveProperty('eventId');
  });
  it('keeps exact target state separate from broad command authority', () => {
    const input = fixture();
    const result = prepare({
      ...input,
      grants: [
        grant('platform.capability-registry', 'simulated'),
        grant('synthetic.module', 'active'),
      ],
    });
    expect(result.status === 'prepared' && result.request.fromState).toBe('disabled');
  });
  it('uses exact scoped state when a broader grant appears first', () => {
    const input = fixture('scaffolded', 'simulated');
    const result = prepare({
      ...input,
      grants: [grant('synthetic.module', 'active'), ...input.grants],
    });
    expect(result.status === 'prepared' && result.request.fromState).toBe('scaffolded');
  });
  it('refuses cross-tenant context atomically', () => {
    const input = fixture();
    expect(codes({ ...input, context: { ...input.context, tenantId: 'other' } })).toContain(
      'tenant-mismatch',
    );
    expect(codes({ ...input, context: { ...input.context, tenantId: '' } })).toContain(
      'tenant-mismatch',
    );
  });
  it('uses the governed command floor', () => {
    const input = fixture();
    expect(
      codes({ ...input, grants: [grant('platform.capability-registry', 'scaffolded')] }),
    ).toContain('command-authority');
  });
  it('does not use target scope to authorize the command', () => {
    const input = fixture();
    expect(
      codes({
        ...input,
        grants: [grant('platform.capability-registry', 'active', input.bound.scope)],
      }),
    ).toContain('command-authority');
  });
  it('copies outputs from frozen authoritative inputs', () => {
    const input = fixture();
    function freeze(value: unknown): void {
      if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    freeze(input);
    expect(prepare(input).status).toBe('prepared');
    expect(codes({ ...input, requested: { evidenceIds: ['unknown'], approvalIds: [] } })).toContain(
      'unknown-id',
    );
  });
  it('preserves selector refusal without partial proofs', () => {
    const input = fixture();
    expect(codes({ ...input, requested: { evidenceIds: ['missing'], approvalIds: [] } })).toContain(
      'unknown-id',
    );
    expect(
      codes({
        ...input,
        catalog: input.catalog.map((entry) => ({ ...entry, validity: 'revoked' })),
      }),
    ).toContain('revoked-proof');
    expect(
      codes({
        ...input,
        catalog: input.catalog.map((entry) =>
          entry.payload.kind === 'approval'
            ? {
                ...entry,
                payload: {
                  kind: 'approval',
                  approval: { role: 'synthetic-owner', approverRef: input.bound.initiatorRef },
                },
              }
            : entry,
        ),
      }),
    ).toContain('self-approval');
  });
  it('uses canonical evidence and independent approval requirements', () => {
    const input = fixture('shadow', 'pilot');
    expect(prepare(input).status).toBe('prepared');
    expect(codes({ ...input, requested: { evidenceIds: [], approvalIds: [] } })).toEqual(
      expect.arrayContaining(['missing-evidence', 'missing-approval']),
    );
    expect(codes({ ...input, metadata: {} })).toContain('missing-rollback-ref');
  });
  it('preserves canonical illegal transition detail', () => {
    expect(codes(fixture('disabled', 'active'))).toContain('illegal-transition');
    const result = prepare(fixture('disabled', 'active'));
    expect(
      result.status === 'refused' &&
        result.reasons.some((reason) => reason.message.includes('adjacent')),
    ).toBe(true);
  });
  it('evaluates ceilings and prerequisite edges using the canonical gate', () => {
    const input = fixture('shadow', 'pilot');
    expect(
      codes({
        ...input,
        registry: {
          ...input.registry,
          ceilings: [
            {
              capabilityId: 'synthetic.module',
              maxState: 'simulated',
              releaseEvidencePrefix: 'synthetic:release/',
              ref: 'synthetic-ceiling',
            },
          ],
        },
      }),
    ).toContain('ceiling:synthetic-ceiling');
    expect(
      codes({
        ...input,
        registry: {
          ...input.registry,
          edges: [
            {
              constraintId: 'synthetic-edge',
              prerequisiteCapabilityId: 'synthetic.prerequisite',
              minimumPrerequisiteState: 'pilot',
              dependentCapabilityId: 'synthetic.module',
              maxDependentStateWithoutPrerequisite: 'simulated',
              requiredNegativeProof: 'synthetic proof',
            },
          ],
        },
      }),
    ).toContain('synthetic-edge');
  });
  it('does not invent optional metadata', () => {
    const input = fixture('scaffolded', 'disabled');
    const withoutMetadata = {
      registry: input.registry,
      grants: input.grants,
      context: input.context,
      bound: input.bound,
      requested: input.requested,
      catalog: input.catalog,
    };
    const result = prepare(withoutMetadata);
    expect(result.status).toBe('prepared');
    if (result.status === 'prepared') {
      for (const key of ['rollbackRef', 'reviewRef', 'reason', 'targetCapabilityId']) {
        expect(result.request).not.toHaveProperty(key);
      }
    }
  });
  it('safely refuses malformed and unknown targets without exception text', () => {
    for (const malformed of [null, {}, { secret: 'do-not-leak' }]) {
      const result = prepare(malformed as unknown as Input);
      expect(result.status).toBe('refused');
      expect(JSON.stringify(result)).not.toContain('do-not-leak');
      expect(result).not.toHaveProperty('request');
    }
    const input = fixture();
    expect(
      codes({
        ...input,
        registry: {
          ...input.registry,
          definitions: input.registry.definitions.filter(
            (definition) => definition.capabilityId !== input.bound.capabilityId,
          ),
        },
      }),
    ).toContain('invalid-input');
    expect(
      codes({ ...input, bound: { ...input.bound, targetState: 'unknown' as CapabilityState } }),
    ).toContain('invalid-bound');
    expect(codes({ ...input, metadata: { targetCapabilityId: 'unknown.target' } })).toContain(
      'invalid-input',
    );
    expect(codes({ ...input, metadata: { rollbackRef: '' } })).toContain('invalid-metadata');
  });
});

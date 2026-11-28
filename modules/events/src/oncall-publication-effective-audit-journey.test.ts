import {
  capabilityRegistryV1,
  CapabilityDeniedError,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it, vi } from 'vitest';

import * as audit from '../../audit-evidence/src/audit.js';
import { publishOnCallRotationCommand } from './commands/publish-oncall-rotation.command.js';
import { OnCallError, resolveEffectiveRotation, type OnCallRotation } from './oncall.js';

const tenant = 'northwind-synthetic';
const location = 'loc-synthetic-north';
const actor = 'synthetic-ops:pkg101';
const occurredAt = '2026-05-01T12:00:00Z';
const context = Object.freeze({ tenantId: tenant, scope: Object.freeze({}) });

function rotation(version: number, effectiveOn: string, memberRef: string): OnCallRotation {
  return Object.freeze({
    rotationId: 'oncall-synthetic-north',
    version,
    effectiveOn,
    locationId: location,
    coverageMode: '24x7',
    serviceScopes: Object.freeze(['concierge-urgent', 'longevity']),
    memberOrder: Object.freeze([
      Object.freeze({ memberRef, serviceScopes: Object.freeze(['concierge-urgent', 'longevity']) }),
    ]),
  });
}

function grantAt(state: CapabilityGrant['state']): readonly CapabilityGrant[] {
  // Test-only grants; configured production/seed grants are never mutated.
  return Object.freeze([
    Object.freeze({
      capabilityId: 'platform.tasking-engine',
      tenantId: tenant,
      scope: Object.freeze({}),
      state,
      sinceEventId: 'synthetic-cap:pkg101',
      evidenceRefs: Object.freeze(['synthetic-evidence:pkg101']),
      rollbackRef: 'synthetic-rollback:pkg101',
      synthetic: true,
    }),
  ]);
}

function fixtures() {
  const v1 = rotation(1, '2026-01-01', 'synthetic-provider:original');
  const v2 = rotation(2, '2026-06-01', 'synthetic-provider:future');
  // A higher, already-effective foreign-location version catches a missing filter.
  const elsewhere = Object.freeze({
    ...rotation(99, '2026-01-01', 'synthetic-provider:elsewhere'),
    rotationId: 'oncall-synthetic-south',
    locationId: 'loc-synthetic-south',
  });
  return { v1, v2, elsewhere, before: Object.freeze([elsewhere, v1]) };
}

describe('PKG101 on-call publication -> audit -> effective rotation (in memory)', () => {
  it('audits the returned v2 identity but keeps v1 effective until the inclusive boundary', () => {
    // Catches disconnected audit fixtures, early activation, wrong version/member,
    // missing location isolation, and selector mutation of the supplied catalog.
    const { v1, v2, elsewhere, before } = fixtures();
    const snapshot = JSON.stringify({ v1, v2, elsewhere, before });
    expect(resolveEffectiveRotation(before, location, '2026-05-31')).toBe(v1);
    const input = Object.freeze({ tenantId: tenant, rotation: v2, actorRef: actor, occurredAt });
    const invocation = publishOnCallRotationCommand.invoke(
      capabilityRegistryV1,
      grantAt('simulated'),
      context,
      input,
    );
    expect(invocation.decision).toMatchObject({
      allowed: true,
      capabilityId: 'platform.tasking-engine',
      tenantId: tenant,
      grantState: 'simulated',
      minimumState: 'simulated',
      checkpoint: 'drain',
      sinceEventId: 'synthetic-cap:pkg101',
    });
    expect(invocation.result.rotation).toBe(v2);
    expect(invocation.result.rotation.memberOrder).toEqual([
      { memberRef: 'synthetic-provider:future', serviceScopes: ['concierge-urgent', 'longevity'] },
    ]);

    const emitted = audit.emitAuditEvent(audit.emptyChainState, {
      ...invocation.result.auditInput,
      auditId: 'pkg101-publish-rotation-v2',
      synthetic: true,
    });
    expect(emitted.record).toEqual({
      auditId: 'pkg101-publish-rotation-v2',
      tenantId: tenant,
      stream: 'config-change',
      action: 'publish-oncall-rotation',
      actorRef: actor,
      occurredAt,
      detail: { config_ref: 'oncall-rotation:oncall-synthetic-north:v2' },
      synthetic: true,
      chainDay: '2026-05-01',
      chainSeq: 1,
      prevHash: audit.genesisHash,
      entryHash: emitted.record.entryHash,
    });
    expect(emitted.state.get(`${tenant}|2026-05-01`)).toEqual({
      seq: 1,
      head: emitted.record.entryHash,
    });
    expect(audit.verifyAuditChain([emitted.record])).toEqual({
      valid: true,
      chains: 1,
      records: 1,
      breaks: [],
    });
    expect(audit.emptyChainState.size).toBe(0);

    // This is a local test catalog, not a registry write or a generated schedule.
    const catalog = Object.freeze([...before, invocation.result.rotation]);
    const catalogSnapshot = JSON.stringify(catalog);
    expect(resolveEffectiveRotation(catalog, location, '2026-05-31')).toBe(v1);
    expect(resolveEffectiveRotation(catalog, location, '2026-06-01')).toBe(v2);
    expect(resolveEffectiveRotation(catalog, location, '2026-06-02')).toBe(v2);
    expect(resolveEffectiveRotation(catalog, 'loc-synthetic-south', '2026-06-01')).toBe(elsewhere);
    expect(
      resolveEffectiveRotation(catalog, 'loc-synthetic-unknown', '2026-06-01'),
    ).toBeUndefined();
    expect(JSON.stringify(catalog)).toBe(catalogSnapshot);
    expect(JSON.stringify({ v1, v2, elsewhere, before })).toBe(snapshot);
    expect(before).toEqual([elsewhere, v1]);
    expect(Object.isFrozen(catalog)).toBe(true);
  });

  it('refuses uncovered 24x7 scope without producing an audit or changing the catalog', () => {
    // Catches publication that bypasses real coverage validation or records success
    // and installs the malformed rotation after a failed domain result.
    const { v1, v2, before } = fixtures();
    const malformed = Object.freeze({
      ...v2,
      serviceScopes: Object.freeze(['concierge-urgent', 'longevity', 'uncovered']),
    });
    const snapshot = JSON.stringify({ before, malformed });
    let catalog: readonly OnCallRotation[] = before;
    const records: audit.AuditRecord[] = [];
    const emitter = vi.spyOn(audit, 'emitAuditEvent');
    try {
      expect(() => {
        const invocation = publishOnCallRotationCommand.invoke(
          capabilityRegistryV1,
          grantAt('simulated'),
          context,
          { tenantId: tenant, rotation: malformed, actorRef: actor, occurredAt },
        );
        const emitted = audit.emitAuditEvent(audit.emptyChainState, {
          ...invocation.result.auditInput,
          auditId: 'pkg101-malformed-must-not-emit',
          synthetic: true,
        });
        records.push(emitted.record);
        catalog = Object.freeze([...catalog, invocation.result.rotation]);
      }).toThrow(
        new OnCallError(
          'rotation oncall-synthetic-north is 24x7 but no provisioned member covers service scope "uncovered"',
        ),
      );
      expect(emitter).not.toHaveBeenCalled();
      expect(records).toEqual([]);
      expect(catalog).toBe(before);
      expect(resolveEffectiveRotation(catalog, location, '2026-06-01')).toBe(v1);
      expect(JSON.stringify({ before, malformed })).toBe(snapshot);
      expect(audit.emptyChainState.size).toBe(0);
    } finally {
      emitter.mockRestore();
    }
  });

  it.each(['scaffolded', 'disabled'] as const)(
    'denies %s before domain input access, success audit, or catalog change',
    (state) => {
      // A rotation getter proves the command gate runs before the domain body;
      // a downstream no-audit assertion alone would miss domain execution.
      const { v1, v2, before } = fixtures();
      const grants = grantAt(state);
      const snapshot = JSON.stringify({ before, v2, grants });
      let catalog: readonly OnCallRotation[] = before;
      let rotationReads = 0;
      const records: audit.AuditRecord[] = [];
      const emitter = vi.spyOn(audit, 'emitAuditEvent');
      try {
        expect(() => {
          const invocation = publishOnCallRotationCommand.invoke(
            capabilityRegistryV1,
            grants,
            context,
            {
              tenantId: tenant,
              actorRef: actor,
              occurredAt,
              get rotation() {
                rotationReads += 1;
                return v2;
              },
            },
          );
          const emitted = audit.emitAuditEvent(audit.emptyChainState, {
            ...invocation.result.auditInput,
            auditId: `pkg101-${state}-must-not-emit`,
            synthetic: true,
          });
          records.push(emitted.record);
          catalog = Object.freeze([...catalog, invocation.result.rotation]);
        }).toThrow(CapabilityDeniedError);
        expect(rotationReads).toBe(0);
        expect(emitter).not.toHaveBeenCalled();
        expect(records).toEqual([]);
        expect(catalog).toBe(before);
        expect(resolveEffectiveRotation(catalog, location, '2026-06-01')).toBe(v1);
        expect(JSON.stringify({ before, v2, grants })).toBe(snapshot);
        expect(audit.emptyChainState.size).toBe(0);
      } finally {
        emitter.mockRestore();
      }
    },
  );
});

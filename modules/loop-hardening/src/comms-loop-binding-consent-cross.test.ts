/**
 * Consent cross-check (pair 9): the real `CommsLoopBinding`, with its consent reader bound
 * to a ledger built from the real WP-018 functions. The loop's thread is a treatment thread,
 * so the ledger semantics matter: an inbound STOP does not halt care messages, an explicit
 * treatment revocation does.
 */
import type { ConsentAttemptScope } from '@practicehub/comms';
import {
  appendConsentEvent,
  applyKeyword,
  resolveConsentState,
  type ConsentAction,
  type ConsentEvent,
  type ConsentPurpose,
} from '@practicehub/consent';
import { SimProcessKill, VendorSimEngine } from '@practicehub/vendor-sim-kit';
import { twilioSim } from '@practicehub/vendor-simulator';
import { describe, expect, it } from 'vitest';

import { CommsLoopBinding } from './bindings/comms-loop.js';
import type { KillPoint } from './manifest.js';

const tenantId = 'northwind-synthetic';
const personRef = 'wp033-person-1';

function setup(killPoint?: KillPoint) {
  const engine = new VendorSimEngine({ rails: [twilioSim] });
  if (killPoint !== undefined) {
    engine.controller.armScenario({
      railId: 'RAIL-003',
      primitiveId: 'X-02',
      dataPolicy: 'synthetic-only',
      options: { killPoint },
    });
  }
  const logs = new Map<string, readonly ConsentEvent[]>();
  let seq = 0;
  const record = (
    tenant: string,
    purpose: ConsentPurpose,
    action: ConsentAction,
    effectiveAt: string,
  ): void => {
    seq += 1;
    logs.set(
      tenant,
      appendConsentEvent(logs.get(tenant) ?? [], {
        consentEventId: `wp033-binding-cross-${String(seq)}`,
        tenantId: tenant,
        personRef,
        scope: { type: 'communication', channel: 'sms', purpose },
        action,
        effectiveAt,
        source: 'portal_form',
        evidenceRef: `cross:wp033-binding-${String(seq)}`,
        jurisdiction: 'virtual',
        policyVersion: 'cross-synthetic-v1',
        quietHoursTz: 'UTC',
        synthetic: true,
      }).log,
    );
  };
  record(tenantId, 'treatment', 'grant', '2026-09-12T14:00:00.000Z');
  record(tenantId, 'operations', 'grant', '2026-09-12T14:00:00.000Z');
  const stop = (): void => {
    const outcome = applyKeyword({
      personRef,
      channel: 'sms',
      keyword: 'STOP',
      idBase: 'wp033-binding-cross-stop',
      inboundEvidenceRef: 'cross:wp033-binding-inbound-stop',
      jurisdiction: 'virtual',
      policyVersion: 'cross-synthetic-v1',
      effectiveAt: '2026-09-12T14:59:00.000Z',
      quietHoursTz: 'UTC',
    });
    if (outcome.kind !== 'revoke') throw new Error('fixture: STOP must revoke');
    for (const event of outcome.events) {
      logs.set(tenantId, appendConsentEvent(logs.get(tenantId) ?? [], { ...event, tenantId }).log);
    }
  };
  const reads: ConsentAttemptScope[] = [];
  const binding = new CommsLoopBinding(engine, 'wp033-binding-cross-message', (scope) => {
    reads.push(scope);
    return resolveConsentState(logs.get(scope.tenantId) ?? [], scope.personRef, {
      type: 'communication',
      channel: scope.channel,
      purpose: scope.purpose,
    });
  });
  return { binding, reads, record, stop, logs, effects: () => engine.snapshot().effects };
}

describe('comms loop binding on a consent ledger (cross-check)', () => {
  it('the binding asks the ledger for exactly its own thread scope and lands one effect', async () => {
    const h = setup();
    await h.binding.dispatch();
    await h.binding.settle();
    expect(h.reads).toHaveLength(1);
    expect(h.reads[0]).toMatchObject({ tenantId, personRef, channel: 'sms', purpose: 'treatment' });
    expect(h.effects()).toHaveLength(1);
    expect(h.binding.productObservation().state).toBe('delivered');
  });

  it('an inbound STOP while the process is down does not halt the care message: operations is revoked, treatment is not', async () => {
    const h = setup('before-effect');
    await expect(h.binding.dispatch()).rejects.toBeInstanceOf(SimProcessKill);
    h.stop();
    const log = h.logs.get(tenantId) ?? [];
    const state = (purpose: ConsentPurpose) =>
      resolveConsentState(log, personRef, { type: 'communication', channel: 'sms', purpose })
        ?.currentState;
    expect(state('operations')).toBe('opted_out');
    expect(state('treatment')).toBe('opted_in');
    await h.binding.recover('before-effect');
    await h.binding.settle();
    expect(h.effects()).toHaveLength(1);
    expect(h.binding.productObservation().state).toBe('delivered');
  });

  it.each(['revoke', 'block', 'expire'] as const)(
    'a treatment %s on the ledger while the process is down: recovery sends nothing and records the refusal',
    async (action) => {
      const h = setup('before-effect');
      await expect(h.binding.dispatch()).rejects.toBeInstanceOf(SimProcessKill);
      h.record(tenantId, 'treatment', action, '2026-09-12T14:59:00.000Z');
      await h.binding.recover('before-effect');
      await h.binding.settle();
      const product = h.binding.productObservation();
      expect(h.effects()).toEqual([]);
      expect(product.state).toBe('consent-refused');
      expect(product.evidenceRefs[0]).toMatch(/^consent-audit:/);
      expect(product.consentChecked).toBe(true);
    },
  );

  it('a treatment revocation at another tenant for the same person does not stop this send, given a reader that reads per tenant', async () => {
    const h = setup('before-effect');
    await expect(h.binding.dispatch()).rejects.toBeInstanceOf(SimProcessKill);
    h.record('riverbend-synthetic', 'treatment', 'grant', '2026-09-12T14:00:00.000Z');
    h.record('riverbend-synthetic', 'treatment', 'revoke', '2026-09-12T14:59:00.000Z');
    await h.binding.recover('before-effect');
    await h.binding.settle();
    expect(h.effects()).toHaveLength(1);
    expect(h.binding.productObservation().state).toBe('delivered');
  });
});

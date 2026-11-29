/**
 * The comms loop binding itself, with consent revoked after the worker took its snapshot:
 * a refusal is a recorded no-send outcome with evidence, on first dispatch and on recovery.
 */
import type { ConsentAttemptScope } from '@practicehub/comms';
import type { ConsentStateRow } from '@practicehub/consent';
import { SimProcessKill, VendorSimEngine } from '@practicehub/vendor-sim-kit';
import { twilioSim } from '@practicehub/vendor-simulator';
import { describe, expect, it } from 'vitest';

import { CommsLoopBinding } from './bindings/comms-loop.js';
import type { KillPoint } from './manifest.js';

const optedOut: ConsentStateRow = {
  tenantId: 'northwind-synthetic',
  personRef: 'wp033-person-1',
  scopeKey: 'communication|channel=sms|purpose=treatment',
  scopeType: 'communication',
  channel: 'sms',
  purpose: 'treatment',
  currentState: 'opted_out',
  effectiveAt: '2026-09-12T14:59:00.000Z',
  lastEventId: 'wp033-revoke-1',
  quietHoursTz: 'UTC',
  jurisdiction: 'virtual',
  synthetic: true,
};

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
  let revoked = false;
  const reads: ConsentAttemptScope[] = [];
  const optIn: ConsentStateRow = { ...optedOut, currentState: 'opted_in', lastEventId: 'c-1' };
  const binding = new CommsLoopBinding(engine, 'wp033-refusal-message', (scope) => {
    reads.push(scope);
    return revoked ? optedOut : optIn;
  });
  return {
    binding,
    reads,
    revoke: () => {
      revoked = true;
    },
    effects: () => engine.snapshot().effects,
  };
}

describe('comms loop binding: consent refused at the send', () => {
  it('control: the default reader keeps the standing opt-in and one effect lands', async () => {
    const engine = new VendorSimEngine({ rails: [twilioSim] });
    const binding = new CommsLoopBinding(engine, 'wp033-refusal-control');
    await binding.dispatch();
    await binding.settle();
    expect(engine.snapshot().effects).toHaveLength(1);
    expect(binding.productObservation().state).toBe('delivered');
  });

  it('revoked before the first dispatch: no provider effect, state consent-refused, audit as evidence, no exception', async () => {
    const h = setup();
    h.revoke();
    await h.binding.dispatch();
    await h.binding.settle();
    const product = h.binding.productObservation();
    expect(h.effects()).toEqual([]);
    expect(h.reads).toHaveLength(1);
    expect(product.state).toBe('consent-refused');
    expect(product.evidenceRefs).toHaveLength(1);
    expect(product.evidenceRefs[0]).toMatch(/^consent-audit:/);
    expect(product.ownedException).toBeUndefined();
    expect(product.consentChecked).toBe(true);
    expect(product.correlationExact).toBe(true);
  });

  it('killed before the effect, revoked while down: recovery records the refusal and sends nothing', async () => {
    const h = setup('before-effect');
    await expect(h.binding.dispatch()).rejects.toBeInstanceOf(SimProcessKill);
    h.revoke();
    await h.binding.recover('before-effect');
    await h.binding.settle();
    const product = h.binding.productObservation();
    expect(h.effects()).toEqual([]);
    expect(product.state).toBe('consent-refused');
    expect(product.evidenceRefs[0]).toMatch(/^consent-audit:/);
    expect(product.recoveryAttempts).toBe(2);
  });

  it('killed after the receipt, revoked while down: no second attempt, and the message that did go out is settled by its receipt', async () => {
    const h = setup('after-receipt');
    await expect(h.binding.dispatch()).rejects.toBeInstanceOf(SimProcessKill);
    expect(h.effects()).toHaveLength(1);
    const attempts = h.effects()[0]?.attempts;
    h.revoke();
    await h.binding.recover('after-receipt');
    const held = h.binding.productObservation();
    expect(held.state).toBe('unknown');
    expect(held.ownedException?.reason).toBe('CPaaS_EFFECT_BEFORE_CONSENT_REFUSAL');
    await h.binding.settle();
    const product = h.binding.productObservation();
    expect(h.effects()).toHaveLength(1);
    expect(h.effects()[0]?.attempts).toBe(attempts);
    expect(product.state).toBe('delivered');
    expect(product.evidenceRefs.some((ref) => ref.startsWith('consent-audit:'))).toBe(true);
    // The reason survives the receipt that cleared the owned exception.
    expect(product.ownedException).toBeUndefined();
    expect(product.evidenceRefs).toContain('exception:CPaaS_EFFECT_BEFORE_CONSENT_REFUSAL');
    expect(product.correlationExact).toBe(true);
  });

  it.each([
    ['another tenant', { tenantId: 'riverbend-synthetic' }],
    ['another person', { personRef: 'wp033-person-2' }],
    ['another purpose', { purpose: 'marketing' as const }],
    [
      'a scope key that disagrees with its own channel and purpose',
      { scopeKey: 'communication|channel=sms|purpose=marketing' },
    ],
  ])(
    'a reader that returns the row of %s: nothing is sent, the refusal is recorded, and a named owner holds the misbinding',
    async (_name, overrides) => {
      const engine = new VendorSimEngine({ rails: [twilioSim] });
      const foreign: ConsentStateRow = { ...optedOut, currentState: 'opted_in', ...overrides };
      const binding = new CommsLoopBinding(engine, 'wp033-misbound-message', () => foreign);
      await binding.dispatch();
      await binding.settle();
      const product = binding.productObservation();
      expect(engine.snapshot().effects).toEqual([]);
      expect(product.state).toBe('consent-refused');
      expect(product.ownedException?.reason).toBe('CONSENT_READ_MISBOUND');
      expect(product.evidenceRefs).toContain('exception:CONSENT_READ_MISBOUND');
      expect(product.evidenceRefs.some((ref) => ref.startsWith('consent-audit:'))).toBe(true);
      expect(product.correlationExact).toBe(true);
    },
  );

  it('killed before the effect, reader misbound on recovery: recovery ends with a recorded outcome, not an error', async () => {
    const engine = new VendorSimEngine({ rails: [twilioSim] });
    engine.controller.armScenario({
      railId: 'RAIL-003',
      primitiveId: 'X-02',
      dataPolicy: 'synthetic-only',
      options: { killPoint: 'before-effect' },
    });
    let misbound = false;
    const good: ConsentStateRow = { ...optedOut, currentState: 'opted_in', lastEventId: 'c-1' };
    const binding = new CommsLoopBinding(engine, 'wp033-misbound-recovery', () =>
      misbound ? { ...good, tenantId: 'riverbend-synthetic' } : good,
    );
    await expect(binding.dispatch()).rejects.toBeInstanceOf(SimProcessKill);
    misbound = true;
    await binding.recover('before-effect');
    await binding.settle();
    const product = binding.productObservation();
    expect(engine.snapshot().effects).toEqual([]);
    expect(product.state).toBe('consent-refused');
    expect(product.ownedException?.reason).toBe('CONSENT_READ_MISBOUND');
  });

  it('killed after the receipt, reader misbound on recovery: the sent message settles to delivered and the misbinding stays owned work', async () => {
    const engine = new VendorSimEngine({ rails: [twilioSim] });
    engine.controller.armScenario({
      railId: 'RAIL-003',
      primitiveId: 'X-02',
      dataPolicy: 'synthetic-only',
      options: { killPoint: 'after-receipt' },
    });
    let misbound = false;
    const good: ConsentStateRow = { ...optedOut, currentState: 'opted_in', lastEventId: 'c-1' };
    const binding = new CommsLoopBinding(engine, 'wp033-misbound-after-receipt', () =>
      misbound ? { ...good, tenantId: 'riverbend-synthetic' } : good,
    );
    await expect(binding.dispatch()).rejects.toBeInstanceOf(SimProcessKill);
    expect(engine.snapshot().effects).toHaveLength(1);
    const attempts = engine.snapshot().effects[0]?.attempts;
    misbound = true;
    await binding.recover('after-receipt');
    await binding.settle();
    const product = binding.productObservation();
    expect(engine.snapshot().effects).toHaveLength(1);
    expect(engine.snapshot().effects[0]?.attempts).toBe(attempts);
    expect(product.state).toBe('delivered');
    expect(product.ownedException?.reason).toBe('CONSENT_READ_MISBOUND');
    expect(product.evidenceRefs).toContain('exception:CONSENT_READ_MISBOUND');
    expect(product.evidenceRefs).toContain('exception:CPaaS_EFFECT_BEFORE_CONSENT_REFUSAL');
    expect(product.correlationExact).toBe(true);
  });
});

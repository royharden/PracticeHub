/**
 * Consent cross-check (pair 9): the WP-044-FENCE rule measured on the simulated provider.
 *
 * `CommsLoopBinding` holds one fixed opt-in and offers no way to change it, so a revocation
 * cannot be shown through the binding. This file composes the same real parts the binding
 * uses (`sendAccountableMessage`, `TwilioSimClient`, `VendorSimEngine` with the Twilio rail)
 * with a consent ledger built from the real WP-018 functions, and counts effects on the
 * engine's own ledger, including after a simulated process kill and recovery.
 */
import {
  openThread,
  sendAccountableMessage,
  type AccountableMessagePorts,
  type ConsentAttemptScope,
} from '@practicehub/comms';
import {
  appendConsentEvent,
  applyKeyword,
  resolveConsentState,
  type ConsentAuditInput,
  type ConsentEvent,
  type ConsentStateRow,
} from '@practicehub/consent';
import { TwilioSimClient, type HttpTransport } from '@practicehub/cpaas-twilio';
import { SimProcessKill, VendorSimEngine, type RailRequest } from '@practicehub/vendor-sim-kit';
import { twilioSim } from '@practicehub/vendor-simulator';
import { describe, expect, it } from 'vitest';

import type { KillPoint } from './manifest.js';

const tenantId = 'northwind-synthetic';
const personRef = 'wp033-cross-person';
const occurredAt = '2026-09-12T15:00:00.000Z';
const scope = { type: 'communication', channel: 'sms', purpose: 'operations' } as const;

/** The same route the binding's transport serves: one send on RAIL-003. */
class EngineTransport implements HttpTransport {
  public constructor(private readonly engine: VendorSimEngine) {}

  public post(path: string, body: Readonly<Record<string, unknown>>): Promise<unknown> {
    if (path !== '/rails/RAIL-003/send-message') {
      return Promise.reject(new Error(`unknown route ${path}`));
    }
    const response = this.engine.dispatch({
      railId: 'RAIL-003',
      operation: 'send-message',
      idempotencyKey: String(body['idempotencyKey']),
      payloadRef: String(body['payloadRef']),
      requestedAt: String(body['requestedAt']),
      payload: body['payload'],
      synthetic: true,
    } satisfies RailRequest);
    return Promise.resolve({ response, synthetic: true });
  }

  public get(): Promise<unknown> {
    return Promise.resolve({ receipts: this.engine.drainReceipts('RAIL-003'), synthetic: true });
  }
}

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
  let log: readonly ConsentEvent[] = appendConsentEvent([], {
    consentEventId: 'wp033-cross-grant',
    tenantId,
    personRef,
    scope,
    action: 'grant',
    effectiveAt: '2026-09-12T14:00:00.000Z',
    source: 'portal_form',
    evidenceRef: 'cross:wp033-grant',
    jurisdiction: 'FL',
    policyVersion: 'cross-synthetic-v1',
    quietHoursTz: 'America/New_York',
    synthetic: true,
  }).log;
  const current = (): ConsentStateRow | null => resolveConsentState(log, personRef, scope);
  const stop = (): void => {
    const outcome = applyKeyword({
      personRef,
      channel: 'sms',
      keyword: 'STOP',
      idBase: 'wp033-cross-stop',
      inboundEvidenceRef: 'cross:wp033-inbound-stop',
      jurisdiction: 'FL',
      policyVersion: 'cross-synthetic-v1',
      effectiveAt: '2026-09-12T14:59:00.000Z',
    });
    if (outcome.kind !== 'revoke') throw new Error('fixture: STOP must revoke');
    for (const event of outcome.events) log = appendConsentEvent(log, { ...event, tenantId }).log;
  };

  const audits: ConsentAuditInput[] = [];
  const reads: ConsentAttemptScope[] = [];
  let duringNextAudit: (() => void) | null = null;
  const ports: AccountableMessagePorts = {
    cpaas: new TwilioSimClient(new EngineTransport(engine)),
    appendConsentAudit: (audit) => {
      audits.push(audit);
      const hook = duringNextAudit;
      duringNextAudit = null;
      hook?.();
      return Promise.resolve();
    },
    readConsentAtAttempt: (attempt) => {
      reads.push(attempt);
      return Promise.resolve(current());
    },
    now: () => occurredAt,
    appendTaskEventsOnce: () => Promise.resolve(),
  };
  // The worker's snapshot, taken before the first dispatch and reused on recovery.
  const snapshot = current();
  const send = () =>
    sendAccountableMessage(ports, {
      thread: openThread({
        tenantId,
        threadId: 'wp033-cross-thread',
        personRef,
        workItemId: 'wp033-cross-work',
        channel: 'sms',
        purpose: 'operations',
        ownerRef: 'synthetic-staff:communications-1',
      }),
      consent: {
        tenantId,
        personRef,
        channel: 'sms',
        purpose: 'operations',
        state: snapshot,
        urgency: 'routine',
        asOf: occurredAt,
        actorRef: 'synthetic-staff:communications-1',
        occurredAt,
      },
      actorRef: 'synthetic-staff:communications-1',
      messageId: 'wp033-cross-message',
      payloadRef: 'payload:wp033-cross-message',
      occurredAt,
    });
  return {
    send,
    stop,
    audits,
    reads,
    effects: () => engine.snapshot().effects,
    onNextAudit: (hook: () => void) => {
      duringNextAudit = hook;
    },
  };
}

describe('send-attempt consent fence on the simulated provider (cross-check)', () => {
  it('control: with the opt-in standing, one synthetic effect lands on RAIL-003', async () => {
    const h = setup();
    const outcome = await h.send();
    expect(outcome.rail?.status).toBe('accepted');
    expect(h.effects()).toHaveLength(1);
    expect(h.effects()[0]).toMatchObject({ state: 'landed', synthetic: true });
  });

  it('a STOP that lands while the allow decision is audited leaves the provider ledger empty', async () => {
    const h = setup();
    h.onNextAudit(h.stop);
    const outcome = await h.send();
    expect(outcome.rail).toBeNull();
    expect(outcome.consent.reason).toBe('opted-out');
    expect(h.effects()).toEqual([]);
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
    expect(h.reads).toHaveLength(1);
  });

  it('process killed before the effect, STOP while it is down: the recovery dispatch sends nothing', async () => {
    const h = setup('before-effect');
    await expect(h.send()).rejects.toBeInstanceOf(SimProcessKill);
    expect(h.effects()).toEqual([]);
    h.stop();
    // Recovery replays the same message with the snapshot taken before the kill.
    const recovered = await h.send();
    expect(recovered.rail).toBeNull();
    expect(recovered.consent.reason).toBe('opted-out');
    expect(h.effects()).toEqual([]);
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'allow', 'deny']);
  });

  it('control: process killed before the effect with consent unchanged recovers to exactly one effect', async () => {
    const h = setup('before-effect');
    await expect(h.send()).rejects.toBeInstanceOf(SimProcessKill);
    const recovered = await h.send();
    expect(recovered.rail?.status).toBe('accepted');
    expect(h.effects()).toHaveLength(1);
  });

  it('process killed after the receipt, STOP while it is down: the recovery makes no second attempt', async () => {
    const h = setup('after-receipt');
    await expect(h.send()).rejects.toBeInstanceOf(SimProcessKill);
    expect(h.effects()).toHaveLength(1);
    const attemptsBefore = h.effects()[0]?.attempts;
    h.stop();
    const recovered = await h.send();
    expect(recovered.rail).toBeNull();
    expect(recovered.consent.reason).toBe('opted-out');
    expect(h.effects()).toHaveLength(1);
    expect(h.effects()[0]?.attempts).toBe(attemptsBefore);
  });
});

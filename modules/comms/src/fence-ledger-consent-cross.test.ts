/**
 * Consent cross-check (pair 9): the WP-044-FENCE rule on `sendAccountableMessage`, with the
 * re-read bound to a consent ledger built from the real WP-018 functions
 * (`appendConsentEvent`, `resolveConsentState`, `applyKeyword`), one log per tenant.
 *
 * The rule: a revocation that is on the ledger when the send is attempted stops the send,
 * for exactly the tenant, person, channel and purpose being sent, and for nothing else.
 */
import {
  appendConsentEvent,
  applyKeyword,
  reconstructStateAt,
  resolveConsentState,
  type ConsentAction,
  type ConsentAuditInput,
  type ConsentEvent,
  type ConsentEventInput,
  type ConsentPurpose,
  type ConsentStateRow,
} from '@practicehub/consent';
import type { WorkItemEvent } from '@practicehub/events';
import { describe, expect, it } from 'vitest';

import {
  sendAccountableMessage,
  type AccountableMessagePorts,
  type ConsentAttemptScope,
  type MessageSendResult,
} from './accountable-message.js';
import { openThread } from './thread.js';

const northwind = 'northwind-synthetic';
const riverbend = 'riverbend-synthetic';
const personRef = 'cross-person';
const occurredAt = '2026-09-12T16:05:00.000Z';

const accepted: MessageSendResult = {
  status: 'accepted',
  effectKey: 'cross-effect',
  receiptRef: 'cross-receipt',
  requiresReconciliation: false,
  deliveryState: 'accepted',
  synthetic: true,
};

/** A consent ledger: the real event log and fold, held per tenant. */
function consentLedger() {
  const logs = new Map<string, readonly ConsentEvent[]>();
  let seq = 0;
  const append = (input: ConsentEventInput): void => {
    logs.set(input.tenantId, appendConsentEvent(logs.get(input.tenantId) ?? [], input).log);
  };
  const record = (
    tenantId: string,
    person: string,
    purpose: ConsentPurpose,
    action: ConsentAction,
    effectiveAt: string,
    expiresAt?: string,
  ): void => {
    seq += 1;
    append({
      consentEventId: `cross-${String(seq)}`,
      tenantId,
      personRef: person,
      scope: { type: 'communication', channel: 'sms', purpose },
      action,
      effectiveAt,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      source: 'portal_form',
      evidenceRef: `cross:evidence-${String(seq)}`,
      jurisdiction: 'FL',
      policyVersion: 'cross-synthetic-v1',
      quietHoursTz: 'America/New_York',
      synthetic: true,
    });
  };
  /** The current folded row for one scope: what a ledger answers at the attempt. */
  const current = (
    tenantId: string,
    person: string,
    purpose: ConsentPurpose,
  ): ConsentStateRow | null =>
    resolveConsentState(logs.get(tenantId) ?? [], person, {
      type: 'communication',
      channel: 'sms',
      purpose,
    });
  /** A point-in-time read: only events effective at or before `asOf` count. */
  const at = (scope: ConsentAttemptScope): ConsentStateRow | null =>
    reconstructStateAt(
      logs.get(scope.tenantId) ?? [],
      scope.personRef,
      { type: 'communication', channel: scope.channel, purpose: scope.purpose },
      scope.asOf,
    );
  return { append, record, current, at };
}

function harness(options: {
  readonly ledger: ReturnType<typeof consentLedger>;
  readonly tenantId?: string;
  readonly purpose?: ConsentPurpose;
  /** Runs while the first (allow) decision is being audited. */
  readonly duringAllowAudit?: () => void;
  /** Replaces the ledger answer at the attempt (a wrongly bound port). */
  readonly misboundRead?: (scope: ConsentAttemptScope) => ConsentStateRow | null;
  /** The clock at the provider call; defaults to the request instant. */
  readonly attemptAt?: string;
}) {
  const tenantId = options.tenantId ?? northwind;
  const purpose = options.purpose ?? 'operations';
  const audits: ConsentAuditInput[] = [];
  const reads: ConsentAttemptScope[] = [];
  const taskAppends: (readonly WorkItemEvent[])[] = [];
  let transportCalls = 0;
  const ports = {
    cpaas: {
      sendMessage: () => {
        transportCalls += 1;
        return Promise.resolve(accepted);
      },
    },
    appendConsentAudit: (audit: ConsentAuditInput) => {
      audits.push(audit);
      if (audits.length === 1) options.duringAllowAudit?.();
      return Promise.resolve();
    },
    readConsentAtAttempt: (scope: ConsentAttemptScope) => {
      reads.push(scope);
      return Promise.resolve(
        options.misboundRead
          ? options.misboundRead(scope)
          : options.ledger.current(scope.tenantId, scope.personRef, scope.purpose),
      );
    },
    appendTaskEventsOnce: (_tenant: string, _key: string, events: readonly WorkItemEvent[]) => {
      taskAppends.push(events);
      return Promise.resolve();
    },
    now: () => options.attemptAt ?? occurredAt,
  } satisfies AccountableMessagePorts;
  // The caller's snapshot is taken once, before anything else happens.
  const snapshot = options.ledger.current(tenantId, personRef, purpose);
  const send = (holding = false) =>
    sendAccountableMessage(ports, {
      thread: openThread({
        tenantId,
        threadId: 'cross-thread',
        personRef,
        workItemId: 'cross-work',
        channel: 'sms',
        purpose,
        ownerRef: 'guide-1',
      }),
      consent: {
        tenantId,
        personRef,
        channel: 'sms',
        purpose,
        state: snapshot,
        urgency: 'routine',
        asOf: occurredAt,
        actorRef: 'cross-worker',
        occurredAt,
        localHour: 12,
      },
      actorRef: 'cross-worker',
      messageId: 'cross-message',
      payloadRef: 'payload:cross',
      occurredAt,
      ...(holding
        ? { holding: { resolutionDueAt: '2026-09-12T20:05:00.000Z', taskBaseSeq: 0 } }
        : {}),
    });
  return { send, audits, reads, taskAppends, transportCalls: () => transportCalls };
}

function grantedLedger(purposes: readonly ConsentPurpose[] = ['operations']) {
  const ledger = consentLedger();
  for (const purpose of purposes) {
    ledger.record(northwind, personRef, purpose, 'grant', '2026-09-12T15:00:00.000Z');
  }
  return ledger;
}

function stopKeyword(ledger: ReturnType<typeof consentLedger>, tenantId: string): void {
  const outcome = applyKeyword({
    personRef,
    channel: 'sms',
    keyword: ' stop ',
    idBase: 'cross-stop',
    inboundEvidenceRef: 'cross:inbound-stop',
    jurisdiction: 'FL',
    policyVersion: 'cross-synthetic-v1',
    effectiveAt: '2026-09-12T16:04:00.000Z',
  });
  if (outcome.kind !== 'revoke') throw new Error('fixture: STOP must revoke');
  for (const event of outcome.events) ledger.append({ ...event, tenantId });
}

describe('WP-044-FENCE against a consent ledger (cross-check)', () => {
  it('an inbound STOP that lands while the allow decision is audited stops the send', async () => {
    const ledger = grantedLedger();
    const h = harness({ ledger, duringAllowAudit: () => stopKeyword(ledger, northwind) });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.rail).toBeNull();
    expect(outcome.consent.reason).toBe('opted-out');
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
    const refusal = h.audits[1];
    expect(refusal).toMatchObject({
      tenantId: northwind,
      stream: 'consent-event',
      action: 'send-refused',
      correlationRef: `consent:${personRef}:sms:operations`,
      detail: { channel: 'sms', purpose: 'operations', reason: 'opted-out' },
    });
  });

  it.each([
    ['revoke', 'opted-out'],
    ['block', 'blocked'],
    ['expire', 'consent-expired'],
  ] as const)(
    'a ledger %s recorded during the send refuses with %s and sends nothing',
    async (action, reason) => {
      const ledger = grantedLedger();
      const h = harness({
        ledger,
        duringAllowAudit: () =>
          ledger.record(northwind, personRef, 'operations', action, '2026-09-12T16:04:00.000Z'),
      });
      const outcome = await h.send();
      expect(h.transportCalls()).toBe(0);
      expect(outcome.consent.allow).toBe(false);
      expect(outcome.consent.reason).toBe(reason);
      expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
    },
  );

  it('a consent replaced during the send by one that has already run out refuses with consent-expired', async () => {
    // Time-based expiry: no expire event, only an `expiresAt` that is in the past at the send.
    const ledger = grantedLedger();
    const h = harness({
      ledger,
      duringAllowAudit: () =>
        ledger.record(
          northwind,
          personRef,
          'operations',
          'grant',
          '2026-09-12T16:03:00.000Z',
          '2026-09-12T16:04:00.000Z',
        ),
    });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.consent.reason).toBe('consent-expired');
  });

  it('a revocation dated after the request instant but already on the ledger still stops the send, when the port reads the current row', async () => {
    // The worker fixed `occurredAt` when it built the request. The person revokes one second
    // later, before the provider call. The ledger holds the revocation at the attempt.
    // This binding reads the current row and ignores `scope.asOf`. A binding that reads
    // point-in-time at `scope.asOf` misses this revocation: reported to the comms owner.
    const ledger = grantedLedger();
    const h = harness({
      ledger,
      duringAllowAudit: () =>
        ledger.record(northwind, personRef, 'operations', 'revoke', '2026-09-12T16:05:01.000Z'),
    });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.consent.reason).toBe('opted-out');
  });

  it('WP-044-FENCE-ASOF: a port that reads point-in-time sees a revocation dated after the request, because the fence asks as of the attempt clock', async () => {
    const ledger = grantedLedger();
    const h = harness({
      ledger,
      attemptAt: '2026-09-12T16:05:05.000Z',
      misboundRead: (scope) => ledger.at(scope),
      duringAllowAudit: () =>
        ledger.record(northwind, personRef, 'operations', 'revoke', '2026-09-12T16:05:01.000Z'),
    });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.consent.reason).toBe('opted-out');
    expect(h.reads[0]?.asOf).toBe('2026-09-12T16:05:05.000Z');
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
  });

  it('WP-044-FENCE-ASOF: a consent that runs out between the request instant and the attempt is refused, with no ledger change', async () => {
    const ledger = consentLedger();
    ledger.record(
      northwind,
      personRef,
      'operations',
      'grant',
      '2026-09-12T15:00:00.000Z',
      '2026-09-12T16:05:02.000Z',
    );
    const h = harness({ ledger, attemptAt: '2026-09-12T16:05:05.000Z' });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.consent.reason).toBe('consent-expired');
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);

    const inTime = harness({ ledger, attemptAt: '2026-09-12T16:05:01.000Z' });
    expect((await inTime.send()).consent.allow).toBe(true);
    expect(inTime.transportCalls()).toBe(1);
  });

  it('the re-read asks for exactly the scope being sent', async () => {
    const h = harness({ ledger: grantedLedger() });
    await h.send();
    expect(h.transportCalls()).toBe(1);
    expect(h.reads).toEqual([
      { tenantId: northwind, personRef, channel: 'sms', purpose: 'operations', asOf: occurredAt },
    ]);
  });

  it('tenant isolation: the same person revoking at another tenant does not stop this send, and another tenant opt-in does not permit it', async () => {
    const elsewhere = grantedLedger();
    elsewhere.record(riverbend, personRef, 'operations', 'grant', '2026-09-12T15:00:00.000Z');
    const unaffected = harness({
      ledger: elsewhere,
      duringAllowAudit: () =>
        elsewhere.record(riverbend, personRef, 'operations', 'revoke', '2026-09-12T16:04:00.000Z'),
    });
    expect((await unaffected.send()).rail?.status).toBe('accepted');
    expect(unaffected.transportCalls()).toBe(1);

    const here = grantedLedger();
    here.record(riverbend, personRef, 'operations', 'grant', '2026-09-12T15:00:00.000Z');
    const revokedHere = harness({
      ledger: here,
      duringAllowAudit: () =>
        here.record(northwind, personRef, 'operations', 'revoke', '2026-09-12T16:04:00.000Z'),
    });
    expect((await revokedHere.send()).consent.reason).toBe('opted-out');
    expect(revokedHere.transportCalls()).toBe(0);
    expect(here.current(riverbend, personRef, 'operations')?.currentState).toBe('opted_in');
  });

  it.each([
    ['another tenant', riverbend, 'operations'],
    ['another purpose', northwind, 'treatment'],
  ] as const)(
    'a port wrongly bound to %s is refused by the fence itself: it throws and sends nothing',
    async (_label, rowTenant, rowPurpose) => {
      // Isolation above comes from the per-tenant ledger. Here the port hands back a real,
      // opted-in row of the wrong scope and the send must reject it.
      const ledger = grantedLedger();
      ledger.record(rowTenant, personRef, rowPurpose, 'grant', '2026-09-12T15:00:00.000Z');
      const foreign = ledger.current(rowTenant, personRef, rowPurpose);
      expect(foreign?.currentState).toBe('opted_in');
      const h = harness({ ledger, misboundRead: () => foreign });
      await expect(h.send()).rejects.toThrow(/consent state does not match the actual thread send/);
      expect(h.transportCalls()).toBe(0);
    },
  );

  it('person isolation: another person revoking does not stop this send', async () => {
    const ledger = grantedLedger();
    ledger.record(
      northwind,
      'cross-other-person',
      'operations',
      'grant',
      '2026-09-12T15:00:00.000Z',
    );
    const h = harness({
      ledger,
      duringAllowAudit: () =>
        ledger.record(
          northwind,
          'cross-other-person',
          'operations',
          'revoke',
          '2026-09-12T16:04:00.000Z',
        ),
    });
    await h.send();
    expect(h.transportCalls()).toBe(1);
  });

  it('STOP halts operations but not treatment: care messages for the same person still send', async () => {
    const ledger = grantedLedger(['operations', 'treatment']);
    const operations = harness({ ledger, duringAllowAudit: () => stopKeyword(ledger, northwind) });
    expect((await operations.send()).rail).toBeNull();
    expect(operations.transportCalls()).toBe(0);

    const treatment = harness({ ledger, purpose: 'treatment' });
    const outcome = await treatment.send();
    expect(outcome.consent.allow).toBe(true);
    expect(treatment.transportCalls()).toBe(1);
    expect(treatment.reads[0]?.purpose).toBe('treatment');
  });

  it('a fenced refusal on a holding reply starts no task events', async () => {
    const ledger = grantedLedger();
    const h = harness({ ledger, duringAllowAudit: () => stopKeyword(ledger, northwind) });
    const outcome = await h.send(true);
    expect(outcome.taskEvents).toEqual([]);
    expect(h.taskAppends).toEqual([]);
    expect(h.transportCalls()).toBe(0);
  });

  it('a retry with the same stale snapshot stays refused until consent is granted again', async () => {
    const ledger = grantedLedger();
    const h = harness({ ledger, duringAllowAudit: () => stopKeyword(ledger, northwind) });
    await h.send();
    await h.send();
    await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(h.audits.map((audit) => audit.decision)).toEqual([
      'allow',
      'deny',
      'allow',
      'deny',
      'allow',
      'deny',
    ]);

    // This send goes out because the ledger permits it again at the attempt. The caller's
    // snapshot (taken before the STOP) is not what permits it: the three refusals above
    // used the same snapshot.
    ledger.record(northwind, personRef, 'operations', 'grant', '2026-09-12T16:04:30.000Z');
    const afterGrant = await h.send();
    expect(afterGrant.consent.allow).toBe(true);
    expect(h.transportCalls()).toBe(1);
  });
});

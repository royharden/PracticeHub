/**
 * WP-044-FENCE: no send after consent is revoked.
 *
 * RV7's case (WP041-composition-002): the caller holds an opted-in projection, and the
 * revocation enters the consent ledger while the allow decision is being audited. The
 * send must read consent again at the attempt and refuse.
 */
import {
  appendConsentEvent,
  reconstructStateAt,
  type ConsentAuditInput,
  type ConsentEvent,
  type ConsentStateRow,
} from '@practicehub/consent';
import { describe, expect, it } from 'vitest';

import {
  sendAccountableMessage,
  type AccountableMessagePorts,
  type MessageSendResult,
} from './accountable-message.js';
import { openThread } from './thread.js';

const tenantId = 'northwind-synthetic';
const personRef = 'fence-person';
const scope = { type: 'communication', channel: 'sms', purpose: 'operations' } as const;
const occurredAt = '2026-09-12T16:05:00.000Z';
const common = {
  tenantId,
  personRef,
  scope,
  jurisdiction: 'FL',
  policyVersion: 'fence-synthetic-v1',
  quietHoursTz: 'America/New_York',
  synthetic: true,
} as const;

const afterRequest = (seconds: number): string =>
  new Date(Date.parse(occurredAt) + seconds * 1000).toISOString();

function grantedLog(expiresAt?: string): readonly ConsentEvent[] {
  return appendConsentEvent([], {
    ...common,
    action: 'grant',
    source: 'portal_form',
    consentEventId: 'fence-grant',
    effectiveAt: '2026-09-12T16:00:00.000Z',
    evidenceRef: 'fence:synthetic-grant',
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }).log;
}

function revoke(
  log: readonly ConsentEvent[],
  effectiveAt = '2026-09-12T16:02:00.000Z',
): readonly ConsentEvent[] {
  return appendConsentEvent(log, {
    ...common,
    action: 'revoke',
    source: 'sms_keyword',
    consentEventId: 'fence-revoke',
    effectiveAt,
  }).log;
}

const current = (log: readonly ConsentEvent[]): ConsentStateRow | null =>
  reconstructStateAt(log, personRef, scope, occurredAt);

const accepted: MessageSendResult = {
  status: 'accepted',
  effectKey: 'fence-effect',
  receiptRef: 'fence-receipt',
  requiresReconciliation: false,
  deliveryState: 'accepted',
  synthetic: true,
};

function harness(options: {
  readonly onAudit?: (log: readonly ConsentEvent[]) => readonly ConsentEvent[];
  readonly read?: (log: readonly ConsentEvent[]) => Promise<ConsentStateRow | null>;
  /** The clock at the send attempt; the request instant when not given. */
  readonly now?: string;
  readonly initial?: readonly ConsentEvent[];
}) {
  const initial = options.initial ?? grantedLog();
  let log = initial;
  const readAsOf: string[] = [];
  const audits: ConsentAuditInput[] = [];
  const order: string[] = [];
  let transportCalls = 0;
  const ports = {
    cpaas: {
      sendMessage: () => {
        transportCalls += 1;
        order.push('transport');
        return Promise.resolve(accepted);
      },
    },
    appendConsentAudit: (audit: ConsentAuditInput) => {
      audits.push(audit);
      order.push(`audit:${audit.decision}`);
      // The ledger moves while the decision is being audited.
      if (audits.length === 1 && options.onAudit) log = options.onAudit(log);
      return Promise.resolve();
    },
    appendTaskEventsOnce: () => Promise.reject(new Error('no holding work expected')),
    // A point-in-time binding: it folds the ledger as of the instant it is asked for.
    readConsentAtAttempt: (attempt) => {
      order.push('read');
      readAsOf.push(attempt.asOf);
      return options.read
        ? options.read(log)
        : Promise.resolve(reconstructStateAt(log, personRef, scope, attempt.asOf));
    },
    now: () => options.now ?? occurredAt,
  } satisfies AccountableMessagePorts;
  const send = () =>
    sendAccountableMessage(ports, {
      thread: openThread({
        tenantId,
        threadId: 'fence-thread',
        personRef,
        workItemId: 'fence-work',
        channel: 'sms',
        purpose: 'operations',
        ownerRef: 'guide-1',
      }),
      consent: {
        tenantId,
        personRef,
        channel: 'sms',
        purpose: 'operations',
        // The caller's snapshot, taken at the request, before anything moves.
        state: current(initial),
        urgency: 'routine',
        asOf: occurredAt,
        actorRef: 'fence-worker',
        occurredAt,
        localHour: 12,
      },
      actorRef: 'fence-worker',
      messageId: 'fence-message',
      payloadRef: 'payload:fence',
      occurredAt,
    });
  return { send, audits, order, readAsOf, transportCalls: () => transportCalls };
}

describe('send-attempt consent fence', () => {
  it('consent revoked while the allow decision is audited: zero transport calls and one audited refusal', async () => {
    const h = harness({ onAudit: revoke });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.rail).toBeNull();
    expect(outcome.consent.allow).toBe(false);
    expect(outcome.consent.reason).toBe('opted-out');
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
    expect(h.audits.filter((audit) => audit.decision === 'deny')).toHaveLength(1);
    expect(outcome.taskEvents).toEqual([]);
  });

  it('a revocation dated after the request but on the ledger before the send is refused: the re-read uses the attempt clock', async () => {
    const h = harness({
      onAudit: (log) => revoke(log, afterRequest(1)),
      now: afterRequest(2),
    });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.rail).toBeNull();
    expect(outcome.consent.reason).toBe('opted-out');
    expect(h.readAsOf).toEqual([afterRequest(2)]);
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
  });

  it('consent that expires between the request and the send is refused', async () => {
    const h = harness({ initial: grantedLog(afterRequest(1)), now: afterRequest(2) });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.consent.reason).toBe('consent-expired');
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
  });

  it('unchanged consent sends once: the re-read is the last step before the transport and adds no audit', async () => {
    const h = harness({});
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(1);
    expect(outcome.consent.allow).toBe(true);
    expect(outcome.rail?.status).toBe('accepted');
    expect(h.order).toEqual(['audit:allow', 'read', 'transport']);
  });

  it('a snapshot that already denies is refused once, without a second read or audit', async () => {
    const h = harness({});
    const outcome = await sendAccountableMessage(
      {
        cpaas: { sendMessage: () => Promise.reject(new Error('must not send')) },
        appendConsentAudit: (audit) => {
          h.audits.push(audit);
          return Promise.resolve();
        },
        appendTaskEventsOnce: () => Promise.reject(new Error('no holding work expected')),
        readConsentAtAttempt: () => Promise.reject(new Error('must not read')),
        now: () => occurredAt,
      },
      {
        thread: openThread({
          tenantId,
          threadId: 'fence-thread',
          personRef,
          workItemId: 'fence-work',
          channel: 'sms',
          purpose: 'operations',
          ownerRef: 'guide-1',
        }),
        consent: {
          tenantId,
          personRef,
          channel: 'sms',
          purpose: 'operations',
          state: current(revoke(grantedLog())),
          urgency: 'routine',
          asOf: occurredAt,
          actorRef: 'fence-worker',
          occurredAt,
        },
        actorRef: 'fence-worker',
        messageId: 'fence-message',
        payloadRef: 'payload:fence',
        occurredAt,
      },
    );
    expect(outcome.consent.reason).toBe('opted-out');
    expect(h.audits.map((audit) => audit.decision)).toEqual(['deny']);
  });

  it('nothing on record at the attempt denies: a vanished projection never sends', async () => {
    const h = harness({ read: () => Promise.resolve(null) });
    const outcome = await h.send();
    expect(h.transportCalls()).toBe(0);
    expect(outcome.consent.reason).toBe('no-consent-on-record');
    expect(h.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
  });

  it('a failed read at the attempt fails closed: the error surfaces and nothing is sent', async () => {
    const h = harness({ read: () => Promise.reject(new Error('consent store unavailable')) });
    await expect(h.send()).rejects.toThrow(/consent store unavailable/);
    expect(h.transportCalls()).toBe(0);
  });

  it("a re-read that returns another person's, tenant's or scope's state is refused and nothing is sent", async () => {
    const good = current(grantedLog());
    if (good === null) throw new Error('fixture: granted state expected');
    const foreign: Partial<ConsentStateRow>[] = [
      { personRef: 'someone-else' },
      { tenantId: 'riverbend-synthetic' },
      { purpose: 'marketing' },
      { scopeKey: 'communication|channel=sms|purpose=marketing' },
    ];
    for (const overrides of foreign) {
      const h = harness({ read: () => Promise.resolve({ ...good, ...overrides }) });
      await expect(h.send()).rejects.toThrow(/consent state does not match the actual thread send/);
      expect(h.transportCalls()).toBe(0);
    }
  });
});

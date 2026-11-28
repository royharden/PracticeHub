/**
 * Consent cross-check (pair 9): the WP-041 reminder path decided by the real WP-018
 * `canSend` over a consent ledger built with the real `appendConsentEvent`,
 * `resolveConsentState` and `applyKeyword`, one log per tenant.
 *
 * The rule: a reminder is handed to dispatch only when the ledger, read at this attempt
 * for exactly this tenant, person, channel and purpose, still permits it.
 *
 * Limit of what this file proves: the re-read and the per-tenant split are done by the
 * port bound here (`consentLedger().port` replaces `input.state` with the ledger row for
 * the request's tenant). `processReminder` itself passes the queued snapshot to the port
 * and does not check that row's scope. These cases show the reminder path is correct
 * given such a port; they do not show that every port is safe.
 */
import {
  appendConsentEvent,
  applyKeyword,
  canSend,
  resolveConsentState,
  type ConsentAction,
  type ConsentEvent,
  type ConsentEventInput,
  type ConsentPurpose,
} from '@practicehub/consent';
import { describe, expect, it } from 'vitest';
import { computeReminderMaterialFingerprint } from './identity.js';
import type { ConsentDecisionPortV1 } from './ports.js';
import { processReminder } from './reminder-orchestrator.js';
import { Wp040SchedulingRecoveryDoubleV1 } from './testing/wp040-scheduling-recovery-double-v1.js';
import { Wp044ReminderDispatchDoubleV1 } from './testing/wp044-reminder-dispatch-double-v1.js';
import type { CanSendInput, ConsentStateSnapshot, ReminderRequest } from './types.js';

const tenantA = 'synthetic-a';
const tenantB = 'synthetic-b';
const personRef = 'synthetic-person';
const asOf = '2026-09-12T16:00:00.000Z';
const cycle = {
  tenantId: tenantA,
  cycleId: 'annual',
  cycleVersion: 1,
  suppressionToken: 'annual-v1',
  schedulingSourceVersion: 5,
} as const;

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
    effectiveAt = '2026-09-12T15:00:00.000Z',
    expiresAt?: string,
  ): void => {
    seq += 1;
    append({
      consentEventId: `reminder-cross-${String(seq)}`,
      tenantId,
      personRef: person,
      scope: { type: 'communication', channel: 'sms', purpose },
      action,
      effectiveAt,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      source: 'portal_form',
      evidenceRef: `cross:reminder-evidence-${String(seq)}`,
      jurisdiction: 'FL',
      policyVersion: 'cross-synthetic-v1',
      quietHoursTz: 'America/New_York',
      synthetic: true,
    });
  };
  const current = (input: Pick<CanSendInput, 'tenantId' | 'personRef' | 'channel' | 'purpose'>) =>
    resolveConsentState(logs.get(input.tenantId) ?? [], input.personRef, {
      type: 'communication',
      channel: input.channel,
      purpose: input.purpose,
    });
  /** The binding under test: the decision is made on the ledger row read at this call. */
  const port: ConsentDecisionPortV1 = {
    contractVersion: 'wp018-cansend-port/v1',
    canSend: (input) => Promise.resolve(canSend({ ...input, state: current(input) })),
  };
  return { append, record, current, port };
}

function setup() {
  const scheduling = new Wp040SchedulingRecoveryDoubleV1();
  scheduling.setReminderEligibility(cycle, 'eligible');
  const dispatch = new Wp044ReminderDispatchDoubleV1();
  const ledger = consentLedger();
  ledger.record(tenantA, personRef, 'operations', 'grant');
  // The worker's snapshot: taken once, when the reminder was queued.
  const queuedSnapshot = ledger.current({
    tenantId: tenantA,
    personRef,
    channel: 'sms',
    purpose: 'operations',
  });
  if (queuedSnapshot === null) throw new Error('fixture: opt-in expected');

  function request(attemptId: string, state: ConsentStateSnapshot | null): ReminderRequest {
    const draft: ReminderRequest = {
      ...cycle,
      personRef,
      appointmentRef: 'synthetic-appointment',
      reminderId: 'annual',
      attemptId,
      effectKey: `effect-${attemptId}`,
      idempotencyKey: `key-${attemptId}`,
      immutablePayloadFingerprint: '',
      templateRef: 'annual-recall',
      templateVersion: 'v1',
      channel: 'sms',
      purpose: 'operations',
      requestedAt: asOf,
      expiresAt: '2026-09-13T16:00:00.000Z',
      consent: {
        tenantId: tenantA,
        personRef,
        channel: 'sms',
        purpose: 'operations',
        state,
        urgency: 'routine',
        actorRef: 'synthetic-worker',
        occurredAt: asOf,
        carrierStopSet: false,
        governingSourceAffirmative: true,
        overlay: {
          chdOptInRequired: false,
          chdSaleSeparateAuth: false,
          aiDisclosureRequired: false,
          counselReviewPending: false,
          defaultsApplied: false,
          obligations: [],
        },
      },
      time: { asOf, timeZone: 'America/New_York', localHour: 12, trusted: true },
    };
    return { ...draft, immutablePayloadFingerprint: computeReminderMaterialFingerprint(draft) };
  }

  async function run(
    attemptId: string,
    port: ConsentDecisionPortV1 = ledger.port,
    state: ConsentStateSnapshot | null = queuedSnapshot,
  ) {
    dispatch.setActualAttemptFacts({
      ...cycle,
      attemptId,
      consent: 'allowed',
      scheduling: 'eligible',
    });
    return processReminder(scheduling, port, dispatch, request(attemptId, state));
  }
  return { ledger, dispatch, run, queuedSnapshot };
}

function stop(ledger: ReturnType<typeof consentLedger>, tenantId: string): void {
  const outcome = applyKeyword({
    personRef,
    channel: 'sms',
    keyword: 'STOP',
    idBase: 'reminder-cross-stop',
    inboundEvidenceRef: 'cross:reminder-inbound-stop',
    jurisdiction: 'FL',
    policyVersion: 'cross-synthetic-v1',
    effectiveAt: '2026-09-12T15:59:00.000Z',
  });
  if (outcome.kind !== 'revoke') throw new Error('fixture: STOP must revoke');
  for (const event of outcome.events) ledger.append({ ...event, tenantId });
}

describe('WP-041 reminders, given a consent port that re-reads the ledger per tenant (cross-check)', () => {
  it('hands off once while the ledger opt-in stands, carrying the scope the dispatcher must re-check', async () => {
    const { run, dispatch } = setup();
    const result = await run('first');
    expect(result.outcome).toBe('handed-off');
    const [handoff] = dispatch.requests();
    expect(dispatch.requests()).toHaveLength(1);
    expect(handoff).toMatchObject({
      tenantId: tenantA,
      personRef,
      channel: 'sms',
      purpose: 'operations',
      consentDecision: { allow: true, reason: 'allowed' },
    });
  });

  it('given a port that re-reads, an inbound STOP after the reminder was queued suppresses it: the queued opt-in snapshot is not used', async () => {
    const { run, dispatch, ledger, queuedSnapshot } = setup();
    stop(ledger, tenantA);
    expect(queuedSnapshot.currentState).toBe('opted_in');
    const result = await run('after-stop');
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'opted-out' });
    expect(result.decision?.auditInput).toMatchObject({
      tenantId: tenantA,
      decision: 'deny',
      action: 'send-refused',
      correlationRef: `consent:${personRef}:sms:operations`,
    });
    expect(result.work?.retryRequired).toBe(false);
    expect(dispatch.requests()).toEqual([]);
  });

  it.each([
    ['revoke', 'opted-out'],
    ['block', 'blocked'],
    ['expire', 'consent-expired'],
  ] as const)(
    'a ledger %s suppresses with %s and nothing is dispatched',
    async (action, reason) => {
      const { run, dispatch, ledger } = setup();
      ledger.record(tenantA, personRef, 'operations', action, '2026-09-12T15:59:00.000Z');
      const result = await run(`after-${action}`);
      expect(result).toMatchObject({ outcome: 'suppressed', reason });
      expect(dispatch.requests()).toEqual([]);
    },
  );

  it('a consent whose expiry time has passed at the attempt suppresses, with no expire event on the ledger', async () => {
    const { run, dispatch, ledger } = setup();
    ledger.record(
      tenantA,
      personRef,
      'operations',
      'grant',
      '2026-09-12T15:30:00.000Z',
      '2026-09-12T15:59:59.000Z',
    );
    const result = await run('elapsed');
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'consent-expired' });
    expect(dispatch.requests()).toEqual([]);
  });

  it('given a port that re-reads at every attempt: sent, then suppressed after STOP, then sent after a new grant', async () => {
    const { run, dispatch, ledger } = setup();
    expect((await run('one')).outcome).toBe('handed-off');
    stop(ledger, tenantA);
    expect((await run('two')).outcome).toBe('suppressed');
    ledger.record(tenantA, personRef, 'operations', 'grant', '2026-09-12T15:59:30.000Z');
    expect((await run('three')).outcome).toBe('handed-off');
    expect(dispatch.requests().map((handoff) => handoff.attemptId)).toEqual(['one', 'three']);
  });

  it('with a port that reads per tenant: a STOP at another tenant does not suppress, and an opt-in at another tenant does not permit', async () => {
    const other = setup();
    other.ledger.record(tenantB, personRef, 'operations', 'grant');
    stop(other.ledger, tenantB);
    expect((await other.run('unaffected')).outcome).toBe('handed-off');

    const here = setup();
    here.ledger.record(tenantB, personRef, 'operations', 'grant');
    stop(here.ledger, tenantA);
    const result = await here.run('revoked-here');
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'opted-out' });
    expect(here.dispatch.requests()).toEqual([]);
  });

  it('with a port that reads per purpose: a treatment opt-in does not permit an operations reminder', async () => {
    const { run, dispatch, ledger } = setup();
    ledger.record(tenantA, personRef, 'treatment', 'grant');
    stop(ledger, tenantA);
    expect(
      ledger.current({ tenantId: tenantA, personRef, channel: 'sms', purpose: 'treatment' })
        ?.currentState,
    ).toBe('opted_in');
    expect((await run('ops-after-stop')).reason).toBe('opted-out');
    expect(dispatch.requests()).toEqual([]);
  });

  it('given a port that re-reads, nothing on the ledger for this person suppresses even when the queued snapshot says opted in', async () => {
    const { run, dispatch, queuedSnapshot } = setup();
    const empty = consentLedger();
    const result = await run('empty-ledger', empty.port, queuedSnapshot);
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'no-consent-on-record' });
    expect(dispatch.requests()).toEqual([]);
  });
});

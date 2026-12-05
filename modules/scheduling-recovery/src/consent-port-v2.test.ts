import { canSend } from '@practicehub/consent';
import { describe, expect, it } from 'vitest';
import { computeReminderMaterialFingerprint } from './identity.js';
import type { ConsentDecisionPort, ConsentDecisionPortV2 } from './ports.js';
import { processReminder } from './reminder-orchestrator.js';
import { Wp018CanSendDoubleV2, identityOf } from './testing/wp018-cansend-double-v2.js';
import { Wp040SchedulingRecoveryDoubleV1 } from './testing/wp040-scheduling-recovery-double-v1.js';
import { Wp044ReminderDispatchDoubleV1 } from './testing/wp044-reminder-dispatch-double-v1.js';
import type { ConsentRowIdentity, ConsentStateSnapshot, ReminderRequest } from './types.js';

// WP-041-PORT-V2: the port reads the current row itself and names the row it decided on.
const asOf = '2026-09-12T16:00:00.000Z';
const cycle = {
  tenantId: 'synthetic-a',
  cycleId: 'annual',
  cycleVersion: 1,
  suppressionToken: 'annual-v1',
  schedulingSourceVersion: 5,
} as const;
const own: ConsentStateSnapshot = {
  tenantId: 'synthetic-a',
  personRef: 'synthetic-person',
  channel: 'sms',
  purpose: 'operations',
  scopeType: 'communication',
  scopeKey: 'communication|channel=sms|purpose=operations',
  currentState: 'opted_in',
  effectiveAt: '2026-09-12T15:00:00.000Z',
  lastEventId: 'consent-1',
  quietHoursTz: 'America/New_York',
  jurisdiction: 'FL',
  synthetic: true,
};

function run(port: ConsentDecisionPort, queued: ConsentStateSnapshot | null = own) {
  return runAt(port, asOf, own.quietHoursTz, 12, queued);
}

async function runAt(
  port: ConsentDecisionPort,
  at: string,
  timeZone: string,
  localHour: number,
  queued: ConsentStateSnapshot | null = own,
) {
  const scheduling = new Wp040SchedulingRecoveryDoubleV1();
  scheduling.setReminderEligibility(cycle, 'eligible');
  const dispatch = new Wp044ReminderDispatchDoubleV1();
  const draft: ReminderRequest = {
    ...cycle,
    personRef: own.personRef,
    appointmentRef: 'synthetic-appointment',
    reminderId: 'annual',
    attemptId: 'v2',
    effectKey: 'effect-v2',
    idempotencyKey: 'key-v2',
    immutablePayloadFingerprint: '',
    templateRef: 'annual-recall',
    templateVersion: 'v1',
    channel: 'sms',
    purpose: 'operations',
    requestedAt: at,
    expiresAt: '2026-09-13T16:00:00.000Z',
    consent: {
      tenantId: own.tenantId,
      personRef: own.personRef,
      channel: 'sms',
      purpose: 'operations',
      state: queued,
      urgency: 'routine',
      actorRef: 'synthetic-worker',
      occurredAt: at,
      carrierStopSet: false,
      governingSourceAffirmative: true,
    },
    time: { asOf: at, timeZone, localHour, trusted: true },
  };
  dispatch.setActualAttemptFacts({
    ...cycle,
    attemptId: 'v2',
    consent: 'allowed',
    scheduling: 'eligible',
  });
  const result = await processReminder(scheduling, port, dispatch, {
    ...draft,
    immutablePayloadFingerprint: computeReminderMaterialFingerprint(draft),
  });
  return { result, dispatched: dispatch.requests().length };
}

/** A v2 port over the real WP-018 canSend that decides on `pick(input)` and reports it. */
function realPort(pick: () => ConsentStateSnapshot | null): ConsentDecisionPortV2 & {
  inputs: unknown[];
} {
  const inputs: unknown[] = [];
  return {
    contractVersion: 'wp018-cansend-port/v2',
    inputs,
    canSend(input) {
      inputs.push(input);
      const row = pick();
      return Promise.resolve({
        ...canSend({ ...input, state: row }),
        decidedOn: row === null ? null : identityOf(row),
      });
    },
  };
}

describe('WP-041 consent port v2 (double)', () => {
  it('decides on the current row, not on the snapshot queued with the reminder', async () => {
    // what_bug_this_catches: sending on a queued opt-in after the person opted out.
    const port = new Wp018CanSendDoubleV2();
    port.setRow(own);
    const first = await run(port);
    expect(first.result.outcome).toBe('handed-off');
    expect(first.result.consentRow).toEqual(identityOf(own));

    port.setRow({ ...own, currentState: 'opted_out', lastEventId: 'consent-2', effectiveAt: asOf });
    const revoked = await run(port, own);
    expect(revoked.dispatched).toBe(0);
    expect(revoked.result).toMatchObject({ outcome: 'suppressed', reason: 'opted-out' });
    expect(revoked.result.consentRow).toMatchObject({ lastEventId: 'consent-2' });
  });

  it('judges quiet hours in the current row zone, not the queued snapshot zone', async () => {
    // what_bug_this_catches: the person moved; the queued snapshot says New York (08:30, allowed)
    // but the current row says Los Angeles (05:30, quiet hours). Sending at the stale zone's hour.
    const port = new Wp018CanSendDoubleV2();
    const early = { effectiveAt: '2026-09-12T10:00:00.000Z' };
    port.setRow({
      ...own,
      ...early,
      quietHoursTz: 'America/Los_Angeles',
      lastEventId: 'consent-moved',
    });
    const morning = '2026-09-12T12:30:00.000Z';
    const moved = await runAt(port, morning, 'America/New_York', 8);
    expect(moved.dispatched).toBe(0);
    expect(moved.result).toMatchObject({ outcome: 'suppressed', reason: 'untrusted-time-context' });
    expect(moved.result.work?.retryRequired).toBe(true);

    port.setRow({ ...own, ...early, lastEventId: 'consent-same-zone' });
    const same = await runAt(port, morning, 'America/New_York', 8);
    expect(same.result.outcome).toBe('handed-off');
  });

  it('suppresses with no row on record, whatever the queued snapshot says', async () => {
    const { result, dispatched } = await run(new Wp018CanSendDoubleV2(), own);
    expect(dispatched).toBe(0);
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'no-consent-on-record' });
    expect(result.consentRow).toBeNull();
    expect(result.work?.retryRequired).toBe(false);
  });
});

describe('WP-041 consent port v2 composed with the real WP-018 canSend', () => {
  it('is never given the queued snapshot', async () => {
    const port = realPort(() => own);
    expect((await run(port)).result.outcome).toBe('handed-off');
    expect(port.inputs).toHaveLength(1);
    expect(port.inputs[0]).not.toHaveProperty('state');
  });

  const foreign: ReadonlyArray<[string, ConsentStateSnapshot]> = [
    ['another tenant', { ...own, tenantId: 'synthetic-b' }],
    ['another person', { ...own, personRef: 'someone-else' }],
    [
      'another channel',
      { ...own, channel: 'email', scopeKey: 'communication|channel=email|purpose=operations' },
    ],
    [
      'another purpose',
      { ...own, purpose: 'treatment', scopeKey: 'communication|channel=sms|purpose=treatment' },
    ],
    ['a disclosure scope', { ...own, scopeType: 'disclosure' }],
    ['a non-canonical scope key', { ...own, scopeKey: 'communication|sms|operations' }],
  ];

  it.each(foreign)('suppresses an allow decided on an opted-in row of %s', async (_label, row) => {
    // what_bug_this_catches: a port that picks the wrong row (RV9 case A), which v1 cannot see.
    const { result, dispatched } = await run(
      realPort(() => row),
      {
        ...own,
        currentState: 'opted_out',
      },
    );
    expect(dispatched).toBe(0);
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'consent-scope-mismatch' });
    expect(result.work?.retryRequired).toBe(false);
    expect(result.decision).toBeUndefined();
  });

  it('also refuses a deny decided on another row, instead of reporting its reason', async () => {
    const { result } = await run(
      realPort(() => ({ ...own, tenantId: 'synthetic-b', currentState: 'opted_out' })),
    );
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'consent-scope-mismatch' });
  });
});

describe('WP-041 consent port v2 refuses an inconsistent answer', () => {
  function lying(decidedOn: unknown, allow = true): ConsentDecisionPortV2 {
    return {
      contractVersion: 'wp018-cansend-port/v2',
      canSend(input) {
        const decision = canSend({ ...input, state: allow ? own : null });
        return Promise.resolve({ ...decision, decidedOn } as never);
      },
    };
  }
  const identity: ConsentRowIdentity = identityOf(own);

  it.each<[string, unknown, string]>([
    ['an allow without a row', null, 'consent-scope-mismatch'],
    [
      'a row with an extra field',
      { ...identity, currentState: 'opted_in' },
      'consent-service-unavailable',
    ],
    [
      'a row missing a field',
      { ...identity, lastEventId: undefined },
      'consent-service-unavailable',
    ],
    [
      'a row with an empty event id',
      { ...identity, lastEventId: ' ' },
      'consent-service-unavailable',
    ],
    ['a row that is not an object', 'consent-1', 'consent-service-unavailable'],
  ])('suppresses %s', async (_label, decidedOn, reason) => {
    const { result, dispatched } = await run(lying(decidedOn));
    expect(dispatched).toBe(0);
    expect(result).toMatchObject({ outcome: 'suppressed', reason });
  });

  it('suppresses a v2 decision without the decidedOn field', async () => {
    const port: ConsentDecisionPortV2 = {
      contractVersion: 'wp018-cansend-port/v2',
      canSend: (input) => Promise.resolve(canSend({ ...input, state: own }) as never),
    };
    expect((await run(port)).result).toMatchObject({
      outcome: 'suppressed',
      reason: 'consent-service-unavailable',
    });
  });

  it('refuses an unknown consent port version before anything runs', async () => {
    const port = { contractVersion: 'wp018-cansend-port/v3', canSend: () => Promise.reject() };
    await expect(run(port as never)).rejects.toThrow('unsupported dependency contract version');
  });
});

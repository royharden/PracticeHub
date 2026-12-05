import { canSend, canonicalConsentScopeKey } from '@practicehub/consent';
import { describe, expect, it } from 'vitest';
import { computeReminderMaterialFingerprint } from './identity.js';
import type { ConsentDecisionPortV1 } from './ports.js';
import { communicationScopeKey } from './reminder-eligibility.js';
import { processReminder } from './reminder-orchestrator.js';
import { Wp040SchedulingRecoveryDoubleV1 } from './testing/wp040-scheduling-recovery-double-v1.js';
import { Wp044ReminderDispatchDoubleV1 } from './testing/wp044-reminder-dispatch-double-v1.js';
import type { CanSendInput, ConsentStateSnapshot, ReminderRequest } from './types.js';

// Composition with the real WP-018 evaluator (modules/consent), not the local double:
// the reminder path must re-read current consent at each attempt and suppress on it.
const cycle = {
  tenantId: 'synthetic-a',
  cycleId: 'annual',
  cycleVersion: 1,
  suppressionToken: 'annual-v1',
  schedulingSourceVersion: 5,
} as const;
const asOf = '2026-09-12T16:00:00.000Z';
const scope = {
  tenantId: cycle.tenantId,
  personRef: 'synthetic-person',
  channel: 'sms',
  purpose: 'operations',
} as const;
const optIn: ConsentStateSnapshot = {
  ...scope,
  scopeType: 'communication',
  scopeKey: 'communication|channel=sms|purpose=operations',
  currentState: 'opted_in',
  effectiveAt: '2026-09-12T15:00:00.000Z',
  lastEventId: 'consent-1',
  quietHoursTz: 'America/New_York',
  jurisdiction: 'FL',
  synthetic: true,
};

type ScopeKey = Pick<CanSendInput, 'tenantId' | 'personRef' | 'channel' | 'purpose'>;
const key = ({ tenantId, personRef, channel, purpose }: ScopeKey): string =>
  JSON.stringify([tenantId, personRef, channel, purpose]);

describe('WP-041 reminder path composed with the real WP-018 canSend', () => {
  it('suppresses a stale opted-in reminder after scoped revocation and ignores a foreign tenant row', async () => {
    // what_bug_this_catches: sending on the consent snapshot carried in the request
    // instead of the current consent row for the same tenant, person, channel and purpose.
    const scheduling = new Wp040SchedulingRecoveryDoubleV1();
    scheduling.setReminderEligibility(cycle, 'eligible');
    const dispatch = new Wp044ReminderDispatchDoubleV1();
    const rows = new Map<string, ConsentStateSnapshot>();
    rows.set(key(scope), optIn);
    const currentConsent: ConsentDecisionPortV1 = {
      contractVersion: 'wp018-cansend-port/v1',
      async canSend(input) {
        return canSend({ ...input, state: rows.get(key(input)) ?? null });
      },
    };

    async function run(attemptId: string) {
      const draft: ReminderRequest = {
        ...cycle,
        personRef: scope.personRef,
        appointmentRef: 'synthetic-appointment',
        reminderId: 'annual',
        attemptId,
        effectKey: `effect-${attemptId}`,
        idempotencyKey: `key-${attemptId}`,
        immutablePayloadFingerprint: '',
        templateRef: 'annual-recall',
        templateVersion: 'v1',
        channel: scope.channel,
        purpose: scope.purpose,
        requestedAt: asOf,
        expiresAt: '2026-09-13T16:00:00.000Z',
        consent: {
          ...scope,
          state: optIn,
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
        time: { asOf, timeZone: optIn.quietHoursTz, localHour: 12, trusted: true },
      };
      const request: ReminderRequest = {
        ...draft,
        immutablePayloadFingerprint: computeReminderMaterialFingerprint(draft),
      };
      dispatch.setActualAttemptFacts({
        ...cycle,
        attemptId,
        consent: 'allowed',
        scheduling: 'eligible',
      });
      return processReminder(scheduling, currentConsent, dispatch, request);
    }

    expect((await run('first')).outcome).toBe('handed-off');
    expect(dispatch.requests()).toHaveLength(1);

    rows.set(key(scope), {
      ...optIn,
      currentState: 'opted_out',
      lastEventId: 'consent-2',
      effectiveAt: asOf,
    });
    const revoked = await run('second');
    expect(revoked.reason).toBe('opted-out');
    expect(revoked.work?.retryRequired).toBe(false);
    expect(dispatch.requests()).toHaveLength(1);

    rows.delete(key(scope));
    const foreign: ConsentStateSnapshot = { ...optIn, tenantId: 'synthetic-b' };
    rows.set(key({ ...scope, tenantId: foreign.tenantId }), foreign);
    expect((await run('third')).reason).toBe('no-consent-on-record');
    expect(dispatch.requests()).toHaveLength(1);
    expect(dispatch.actualAttemptCheckCount()).toBe(1);
  });
});

describe('WP-041 refuses a consent row of the wrong scope before the real WP-018 canSend sees it', () => {
  // The real canSend reads only the row's state and expiry. Bound straight through as the port,
  // it would allow on an opted-in row that belongs to someone or something else.
  const passThrough: ConsentDecisionPortV1 = {
    contractVersion: 'wp018-cansend-port/v1',
    canSend: (input) => Promise.resolve(canSend(input)),
  };

  async function attempt(row: ConsentStateSnapshot) {
    const scheduling = new Wp040SchedulingRecoveryDoubleV1();
    scheduling.setReminderEligibility(cycle, 'eligible');
    const dispatch = new Wp044ReminderDispatchDoubleV1();
    const draft: ReminderRequest = {
      ...cycle,
      personRef: scope.personRef,
      appointmentRef: 'synthetic-appointment',
      reminderId: 'annual',
      attemptId: 'scope',
      effectKey: 'effect-scope',
      idempotencyKey: 'key-scope',
      immutablePayloadFingerprint: '',
      templateRef: 'annual-recall',
      templateVersion: 'v1',
      channel: scope.channel,
      purpose: scope.purpose,
      requestedAt: asOf,
      expiresAt: '2026-09-13T16:00:00.000Z',
      consent: {
        ...scope,
        state: row,
        urgency: 'routine',
        actorRef: 'synthetic-worker',
        occurredAt: asOf,
        carrierStopSet: false,
        governingSourceAffirmative: true,
      },
      time: { asOf, timeZone: row.quietHoursTz, localHour: 12, trusted: true },
    };
    dispatch.setActualAttemptFacts({
      ...cycle,
      attemptId: 'scope',
      consent: 'allowed',
      scheduling: 'eligible',
    });
    const result = await processReminder(scheduling, passThrough, dispatch, {
      ...draft,
      immutablePayloadFingerprint: computeReminderMaterialFingerprint(draft),
    });
    return { result, dispatched: dispatch.requests().length };
  }

  it('uses the same canonical scope key as modules/consent', () => {
    // what_bug_this_catches: the local key format drifting from WP-018, which would refuse every row.
    expect(communicationScopeKey(scope)).toBe(
      canonicalConsentScopeKey({ type: 'communication', ...scope }),
    );
    expect(optIn.scopeKey).toBe(communicationScopeKey(scope));
  });

  it('hands off when the carried row is the reminder own opted-in row (control)', async () => {
    const { result, dispatched } = await attempt(optIn);
    expect(result.outcome).toBe('handed-off');
    expect(dispatched).toBe(1);
  });

  it.each<[string, ConsentStateSnapshot]>([
    ['another tenant', { ...optIn, tenantId: 'synthetic-b' }],
    ['another person', { ...optIn, personRef: 'someone-else' }],
    [
      'another channel',
      { ...optIn, channel: 'email', scopeKey: 'communication|channel=email|purpose=operations' },
    ],
    [
      'another purpose',
      {
        ...optIn,
        purpose: 'treatment',
        scopeKey: 'communication|channel=sms|purpose=treatment',
      },
    ],
    ['a disclosure scope', { ...optIn, scopeType: 'disclosure' }],
    ['a non-canonical scope key', { ...optIn, scopeKey: 'communication|sms|operations' }],
  ])('suppresses and dispatches nothing for an opted-in row of %s', async (_label, row) => {
    // what_bug_this_catches: leaving the row's scope to the consent port, which the real
    // canSend does not check.
    const { result, dispatched } = await attempt(row);
    expect(dispatched).toBe(0);
    expect(result.outcome).toBe('suppressed');
    // A contract fault, not an outage: retrying cannot fix it (RV9 post-commit finding 1).
    expect(result.reason).toBe('consent-scope-mismatch');
    expect(result.work?.retryRequired).toBe(false);
    expect(result.decision).toBeUndefined();
  });
});

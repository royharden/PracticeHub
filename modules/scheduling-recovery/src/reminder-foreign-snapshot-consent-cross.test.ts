/**
 * Consent cross-check (pair 9), WP-041-SCOPE. The WP-018 double used by WP-041
 * (`Wp018CanSendDoubleV1`) throws on a consent row whose tenant, person, channel or purpose
 * differs from the request. The real `canSend` does not look at the row's scope, so the
 * reminder path must refuse such a row itself, also when the port passes the request
 * straight through to the real `canSend`.
 */
import { canSend } from '@practicehub/consent';
import { describe, expect, it } from 'vitest';
import { computeReminderMaterialFingerprint } from './identity.js';
import type { ConsentDecisionPortV1 } from './ports.js';
import { processReminder } from './reminder-orchestrator.js';
import { Wp018CanSendDoubleV1 } from './testing/wp018-cansend-double-v1.js';
import { Wp040SchedulingRecoveryDoubleV1 } from './testing/wp040-scheduling-recovery-double-v1.js';
import { Wp044ReminderDispatchDoubleV1 } from './testing/wp044-reminder-dispatch-double-v1.js';
import type { ConsentStateSnapshot, ReminderRequest } from './types.js';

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
const realPassThrough: ConsentDecisionPortV1 = {
  contractVersion: 'wp018-cansend-port/v1',
  canSend: (input) => Promise.resolve(canSend(input)),
};

async function run(port: ConsentDecisionPortV1, state: ConsentStateSnapshot) {
  const scheduling = new Wp040SchedulingRecoveryDoubleV1();
  scheduling.setReminderEligibility(cycle, 'eligible');
  const dispatch = new Wp044ReminderDispatchDoubleV1();
  const draft: ReminderRequest = {
    ...cycle,
    personRef: 'synthetic-person',
    appointmentRef: 'synthetic-appointment',
    reminderId: 'annual',
    attemptId: 'foreign',
    effectKey: 'effect-foreign',
    idempotencyKey: 'key-foreign',
    immutablePayloadFingerprint: '',
    templateRef: 'annual-recall',
    templateVersion: 'v1',
    channel: 'sms',
    purpose: 'operations',
    requestedAt: asOf,
    expiresAt: '2026-09-13T16:00:00.000Z',
    consent: {
      tenantId: 'synthetic-a',
      personRef: 'synthetic-person',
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
  dispatch.setActualAttemptFacts({
    ...cycle,
    attemptId: 'foreign',
    consent: 'allowed',
    scheduling: 'eligible',
  });
  const result = await processReminder(scheduling, port, dispatch, {
    ...draft,
    immutablePayloadFingerprint: computeReminderMaterialFingerprint(draft),
  });
  return { result, dispatched: dispatch.requests().length };
}

const foreignRows: readonly [string, ConsentStateSnapshot][] = [
  ['another tenant', { ...own, tenantId: 'synthetic-b' }],
  ['another person', { ...own, personRef: 'someone-else' }],
  [
    'another purpose',
    { ...own, purpose: 'treatment', scopeKey: 'communication|channel=sms|purpose=treatment' },
  ],
  [
    'another channel',
    { ...own, channel: 'email', scopeKey: 'communication|channel=email|purpose=operations' },
  ],
];

describe('a consent row of the wrong scope carried in a reminder request', () => {
  it.each([
    ['the WP-018 double', new Wp018CanSendDoubleV1()],
    ['the real canSend, bound straight through', realPassThrough],
  ] as const)('control: %s hands off a row of the reminder own scope', async (_label, port) => {
    const { result, dispatched } = await run(port, own);
    expect(dispatched).toBe(1);
    expect(result.outcome).toBe('handed-off');
  });

  it.each(foreignRows)('the WP-018 double refuses a row of %s', async (_label, row) => {
    const { result, dispatched } = await run(new Wp018CanSendDoubleV1(), row);
    expect(dispatched).toBe(0);
    expect(result.outcome).toBe('suppressed');
    // A contract fault, not an outage: named, and never offered for retry.
    expect(result.reason).toBe('consent-scope-mismatch');
    expect(result.work?.retryRequired).toBe(false);
  });

  it.each(foreignRows)(
    'the real canSend, bound straight through, refuses a row of %s',
    async (_label, row) => {
      const { result, dispatched } = await run(realPassThrough, row);
      expect(dispatched).toBe(0);
      expect(result.outcome).toBe('suppressed');
      expect(result.reason).toBe('consent-scope-mismatch');
      expect(result.work?.retryRequired).toBe(false);
    },
  );
});

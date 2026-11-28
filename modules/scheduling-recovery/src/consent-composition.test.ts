import { canSend } from '@practicehub/consent';
import { describe, expect, it } from 'vitest';
import { computeReminderMaterialFingerprint } from './identity.js';
import type { ConsentDecisionPortV1 } from './ports.js';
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
  scopeKey: 'communication|sms|operations',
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

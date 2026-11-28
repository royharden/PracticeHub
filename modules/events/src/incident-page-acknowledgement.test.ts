import { describe, expect, it } from 'vitest';

import {
  acknowledgementRefusalCodes,
  createIncidentPageAcknowledgements,
} from './incident-page-acknowledgement.js';
import type {
  IncidentPageAcknowledgementInput,
  IncidentPageAcknowledgementRefused,
  IncidentPageAcknowledgementResult,
} from './incident-page-acknowledgement.js';
import type { IncidentBoundOnCallRosterInput } from './incident-bound-oncall-roster.js';
import type { OnCallSlot } from './oncall.js';

const at = '2026-10-30T12:00:00Z';
const end = '2026-10-30T13:00:00Z';
const scope = 'scope-synthetic';
const tenant = 'tenant-synthetic';
const member = 'member-synthetic';

function slot(changes: Partial<OnCallSlot> = {}): OnCallSlot {
  return {
    slotId: 'slot-synthetic',
    rotationId: 'rotation-synthetic',
    kind: 'rotation',
    memberRef: member,
    serviceScopes: [scope],
    windowStart: at,
    windowEnd: end,
    status: 'scheduled',
    ...changes,
  };
}

function roster(
  changes: Partial<IncidentBoundOnCallRosterInput> = {},
): IncidentBoundOnCallRosterInput {
  return { tenantId: tenant, atIso: at, requiredServiceScope: scope, slots: [slot()], ...changes };
}

function request(
  changes: Partial<IncidentPageAcknowledgementInput> = {},
): IncidentPageAcknowledgementInput {
  return {
    tenantId: tenant,
    incidentId: 'incident-synthetic',
    decisionId: 'decision-synthetic',
    reason: 'synthetic-reason',
    roster: roster(),
    ...changes,
  };
}

function refused(result: IncidentPageAcknowledgementResult): IncidentPageAcknowledgementRefused {
  expect(result.outcome).toBe('refused');
  if (result.outcome !== 'refused') throw new Error('expected refusal');
  expect(acknowledgementRefusalCodes).toContain(result.code);
  expect(result).not.toHaveProperty('record');
  expect(JSON.stringify(result)).not.toContain('private-arbitrary-error-text');
  return result;
}

describe('incident page acknowledgement', () => {
  it('freezes one record from the real roster primary and keeps a second decision', () => {
    const store = createIncidentPageAcknowledgements();
    const first = store.acknowledge(request());
    expect(first.outcome).toBe('recorded');
    if (first.outcome !== 'recorded') return;
    expect(Object.isFrozen(first.record)).toBe(true);
    expect(first.record).toEqual({
      tenantId: tenant,
      incidentId: 'incident-synthetic',
      serviceScope: scope,
      rosterInstant: at,
      primaryMember: member,
      decisionId: 'decision-synthetic',
      reason: 'synthetic-reason',
    });
    const replay = store.acknowledge(
      request({ reason: 'changed-reason', incidentId: 'other-incident' }),
    );
    expect(replay.outcome).toBe('recorded');
    if (replay.outcome !== 'recorded') return;
    expect(replay.record).toBe(first.record);
    const second = store.acknowledge(
      request({ decisionId: 'decision-two', incidentId: 'incident-two' }),
    );
    expect(second.outcome).toBe('recorded');
    if (second.outcome !== 'recorded') return;
    expect(second.record).not.toBe(first.record);
    expect(second.record.decisionId).toBe('decision-two');
    const still = store.acknowledge(request());
    expect(still.outcome).toBe('recorded');
    if (still.outcome === 'recorded') expect(still.record).toBe(first.record);
  });

  it('accepts a claimed member only when it is the roster primary', () => {
    const store = createIncidentPageAcknowledgements();
    const matched = store.acknowledge(request({ decisionId: 'matched', claimedMember: member }));
    expect(matched.outcome).toBe('recorded');
    if (matched.outcome === 'recorded') expect(matched.record.primaryMember).toBe(member);
    expect(
      refused(store.acknowledge(request({ decisionId: 'mismatch', claimedMember: 'other-member' })))
        .code,
    ).toBe('member_mismatch');
  });

  it.each([
    {
      label: 'null primary',
      value: request({ decisionId: 'gap', roster: roster({ slots: [] }) }),
      code: 'no_primary',
    },
    {
      label: 'other tenant',
      value: request({ decisionId: 'other-tenant', tenantId: 'other-synthetic' }),
      code: 'no_primary',
    },
    {
      label: 'roster refusal',
      value: request({
        decisionId: 'malformed',
        roster: roster({ slots: [slot({ windowEnd: at })] }),
      }),
      code: 'roster_refused',
    },
    {
      label: 'throwing roster getter',
      value: request({
        decisionId: 'throwing-roster',
        roster: {
          get tenantId(): string {
            throw new Error('private-arbitrary-error-text');
          },
        } as IncidentBoundOnCallRosterInput,
      }),
      code: 'roster_refused',
    },
    {
      label: 'blank incident',
      value: request({ decisionId: 'blank', incidentId: ' ' }),
      code: 'blank_incident_id',
    },
    {
      label: 'long reason',
      value: request({ decisionId: 'long', reason: 'x'.repeat(201) }),
      code: 'reason_too_long',
    },
    {
      label: 'non-string decision',
      value: request({ decisionId: 4 }),
      code: 'decision_id_not_string',
    },
  ])('refuses $label with no record', ({ value, code }) => {
    const store = createIncidentPageAcknowledgements();
    expect(refused(store.acknowledge(value)).code).toBe(code);
    const later = store.acknowledge(request({ decisionId: 'after-refusal' }));
    expect(later.outcome).toBe('recorded');
  });

  it('accepts a 200-character reason and does not mutate the caller input', () => {
    const slots: OnCallSlot[] = [slot()];
    const bound = roster({ slots });
    const before = JSON.stringify(bound);
    const input = request({ decisionId: 'bounded', reason: 'y'.repeat(200), roster: bound });
    const result = createIncidentPageAcknowledgements().acknowledge(input);
    expect(result.outcome).toBe('recorded');
    if (result.outcome === 'recorded') expect(result.record.reason).toHaveLength(200);
    expect(JSON.stringify(bound)).toBe(before);
    expect(slots[0]?.memberRef).toBe(member);
    expect(input.incidentId).toBe('incident-synthetic');
  });
});

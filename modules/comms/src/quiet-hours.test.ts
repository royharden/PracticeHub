import { describe, expect, it } from 'vitest';

import {
  QuietHoursError,
  evaluateSendWindow,
  nextWindowOpenAt,
  quietHoursExpiryWork,
  recipientClockReader,
} from './quiet-hours.js';
import {
  QUIET_HOURS_POLICY_VERSION,
  type QuietHoursOverride,
  type SendWindowInput,
} from './v2-contract.js';

const NY = 'America/New_York';
const KOLKATA = 'Asia/Kolkata';

const base: SendWindowInput = {
  instant: '2026-01-15T15:00:00Z',
  timeZone: NY,
  purpose: 'operations',
  urgency: 'routine',
  expiresAt: null,
  override: null,
};
const at = (instant: string, extra: Partial<SendWindowInput> = {}) =>
  evaluateSendWindow({ ...base, instant, ...extra });

const override: QuietHoursOverride = {
  justificationRef: 'justification:synthetic-clinic-closure-1',
  approverRef: 'staff:synthetic-practice-manager-1',
  approverRole: 'practice-manager',
  approvedAt: '2026-01-15T20:00:00Z',
};

describe('evaluateSendWindow — recipient-local [08:00, 21:00)', () => {
  it('REQ-COMM-038 AC4 / REQ-COMM-014 AC1: 07:59 local denies and 08:00 local allows in America/New_York', () => {
    expect(at('2026-01-15T12:59:00Z')).toEqual({
      state: 'deferred',
      localHour: 7,
      localMinute: 59,
      nextOpenAt: '2026-01-15T13:00:00Z',
      policyVersion: QUIET_HOURS_POLICY_VERSION,
    });
    expect(at('2026-01-15T13:00:00Z')).toEqual({
      state: 'open',
      localHour: 8,
      localMinute: 0,
      nextOpenAt: null,
      policyVersion: QUIET_HOURS_POLICY_VERSION,
    });
  });

  it('REQ-COMM-038 AC4 / REQ-COMM-043 AC2: 20:59 local allows and 21:00 local defers to the next local 08:00', () => {
    expect(at('2026-01-16T01:59:00Z')).toMatchObject({
      state: 'open',
      localHour: 20,
      localMinute: 59,
    });
    expect(at('2026-01-16T02:00:00Z')).toMatchObject({
      state: 'deferred',
      localHour: 21,
      localMinute: 0,
      nextOpenAt: '2026-01-16T13:00:00Z',
    });
  });

  it('REQ-COMM-014 AC1: half-hour zone (Asia/Kolkata) minute edges use the real offset, not an hour-rounded one', () => {
    expect(at('2026-01-15T02:29:00Z', { timeZone: KOLKATA })).toMatchObject({
      state: 'deferred',
      localHour: 7,
      localMinute: 59,
      nextOpenAt: '2026-01-15T02:30:00Z',
    });
    expect(at('2026-01-15T02:30:00Z', { timeZone: KOLKATA })).toMatchObject({
      state: 'open',
      localHour: 8,
      localMinute: 0,
    });
    expect(at('2026-01-15T15:29:00Z', { timeZone: KOLKATA })).toMatchObject({
      state: 'open',
      localHour: 20,
      localMinute: 59,
    });
    expect(at('2026-01-15T15:30:00Z', { timeZone: KOLKATA })).toMatchObject({
      state: 'deferred',
      localHour: 21,
      nextOpenAt: '2026-01-16T02:30:00Z',
    });
  });

  it('REQ-COMM-014 AC1: DST gap (America/New_York 2026-03-08) — edges and a deferral that crosses spring-forward', () => {
    expect(at('2026-03-08T11:59:00Z')).toMatchObject({
      state: 'deferred',
      localHour: 7,
      localMinute: 59,
    });
    expect(at('2026-03-08T12:00:00Z')).toMatchObject({
      state: 'open',
      localHour: 8,
      localMinute: 0,
    });
    // 21:00 EST on 03-07 reopens at 08:00 EDT — a 23-hour day, only 10h later.
    expect(at('2026-03-08T02:00:00Z')).toMatchObject({
      state: 'deferred',
      localHour: 21,
      nextOpenAt: '2026-03-08T12:00:00Z',
    });
    // The first instant after the gap reads 03:00 local.
    expect(at('2026-03-08T07:00:00Z')).toMatchObject({
      state: 'deferred',
      localHour: 3,
      localMinute: 0,
      nextOpenAt: '2026-03-08T12:00:00Z',
    });
  });

  it('REQ-COMM-014 AC1: DST fold (America/New_York 2026-11-01) — both 01:30s defer to one 08:00 EST, a 25-hour day', () => {
    expect(at('2026-11-01T01:00:00Z')).toMatchObject({
      state: 'deferred',
      localHour: 21,
      nextOpenAt: '2026-11-01T13:00:00Z',
    });
    expect(at('2026-11-01T05:30:00Z')).toMatchObject({
      localHour: 1,
      localMinute: 30,
      nextOpenAt: '2026-11-01T13:00:00Z',
    });
    expect(at('2026-11-01T06:30:00Z')).toMatchObject({
      localHour: 1,
      localMinute: 30,
      nextOpenAt: '2026-11-01T13:00:00Z',
    });
    expect(at('2026-11-01T12:59:00Z')).toMatchObject({ state: 'deferred', localHour: 7 });
    expect(at('2026-11-01T13:00:00Z')).toMatchObject({ state: 'open', localHour: 8 });
    expect(at('2026-11-02T02:00:00Z')).toMatchObject({ state: 'deferred', localHour: 21 });
  });

  it('thread-api-v2 invariant: an unknown or non-IANA zone fails closed, even for urgent treatment', () => {
    for (const timeZone of ['Not/AZone', '', '+05:30', 'UTC+05:30', `${NY} `]) {
      expect(at('2026-01-15T15:00:00Z', { timeZone })).toEqual({
        state: 'invalid-timezone',
        localHour: null,
        localMinute: null,
        nextOpenAt: null,
        policyVersion: QUIET_HOURS_POLICY_VERSION,
      });
    }
    expect(
      at('2026-01-16T02:00:00Z', {
        timeZone: 'Not/AZone',
        urgency: 'urgent',
        purpose: 'treatment',
      }),
    ).toMatchObject({ state: 'invalid-timezone' });
    expect(recipientClockReader('Not/AZone')).toBeNull();
    expect(nextWindowOpenAt('2026-01-15T15:00:00Z', 'Not/AZone')).toBeNull();
  });

  it('REQ-COMM-014 AC2 / EX1: content expiring at or before the reopen is expired-before-open, never deferred stale', () => {
    const lateEvening = '2026-01-16T02:00:00Z';
    expect(at(lateEvening, { expiresAt: '2026-01-16T13:00:00Z' })).toMatchObject({
      state: 'expired-before-open',
      localHour: 21,
      nextOpenAt: null,
    });
    expect(at(lateEvening, { expiresAt: '2026-01-16T12:59:00Z' })).toMatchObject({
      state: 'expired-before-open',
    });
    expect(at(lateEvening, { expiresAt: '2026-01-16T13:01:00Z' })).toMatchObject({
      state: 'deferred',
      nextOpenAt: '2026-01-16T13:00:00Z',
    });
  });

  it('REQ-COMM-014 EX1: an already-expired instruction is expired even inside the window', () => {
    expect(at('2026-01-15T15:00:00Z', { expiresAt: '2026-01-15T15:00:00Z' })).toMatchObject({
      state: 'expired',
      localHour: 10,
      nextOpenAt: null,
    });
    expect(at('2026-01-15T15:00:00Z', { expiresAt: '2026-01-15T14:00:00Z' }).state).toBe('expired');
  });

  it('REQ-COMM-014 AC1: every retry is re-evaluated at its own instant — a retry crossing 21:00 defers', () => {
    expect(at('2026-01-16T01:59:59Z').state).toBe('open');
    const retry = at('2026-01-16T02:00:00Z');
    expect(retry).toMatchObject({ state: 'deferred', nextOpenAt: '2026-01-16T13:00:00Z' });
    // Minute precision: 07:59:30 is still 07:59 and reopens at the whole minute.
    expect(at('2026-01-15T12:59:30Z')).toMatchObject({
      state: 'deferred',
      localMinute: 59,
      nextOpenAt: '2026-01-15T13:00:00Z',
    });
  });

  it('REQ-COMM-001 AC2 / REQ-COMM-014 AC1: only urgent treatment passes outside the window without an override', () => {
    const night = '2026-01-16T02:00:00Z';
    expect(at(night, { purpose: 'treatment', urgency: 'urgent' })).toMatchObject({
      state: 'open',
      localHour: 21,
    });
    expect(at(night, { purpose: 'operations', urgency: 'urgent' }).state).toBe('deferred');
    expect(at(night, { purpose: 'treatment', urgency: 'routine' }).state).toBe('deferred');
    expect(at(night, { purpose: 'marketing', urgency: 'urgent' }).state).toBe('deferred');
  });

  it('REQ-COMM-043 EX1: an override needs a justified practice-manager/compliance approval and never opens marketing', () => {
    const night = '2026-01-16T02:00:00Z';
    expect(at(night, { override }).state).toBe('open');
    expect(at(night, { override, purpose: 'treatment' }).state).toBe('open');
    expect(
      at(night, { override: { ...override, approverRole: 'compliance-privacy-officer' } }).state,
    ).toBe('open');
    expect(at(night, { override, purpose: 'marketing' }).state).toBe('deferred');
    expect(at(night, { override, purpose: 'payment' }).state).toBe('deferred');
    expect(at(night, { override: { ...override, approvedAt: '2026-01-16T03:00:00Z' } }).state).toBe(
      'deferred',
    );
    expect(() => at(night, { override: { ...override, justificationRef: ' ' } })).toThrow(
      QuietHoursError,
    );
    expect(() =>
      at(night, {
        override: { ...override, approverRole: 'guide' as QuietHoursOverride['approverRole'] },
      }),
    ).toThrow(QuietHoursError);
  });

  it('REQ-COMM-014 EX1: service tier, backlog, or campaign settings are not inputs and cannot bypass quiet hours', () => {
    const decision = evaluateSendWindow({
      ...base,
      instant: '2026-01-16T02:00:00Z',
      purpose: 'marketing',
      // @ts-expect-error service tier is not a send-window input
      serviceTier: 'concierge-priority',
    });
    expect(decision.state).toBe('deferred');
  });

  it('thread-api-v2 invariant: zone-less or malformed instants are refused, not parsed in host-local time', () => {
    expect(() => at('2026-01-15T13:00:00')).toThrow(QuietHoursError);
    expect(() => at('2026-01-15T13:00:00Z', { expiresAt: 'soon' })).toThrow(QuietHoursError);
    expect(at('2026-01-15T08:00:00-05:00')).toMatchObject({ state: 'open', localHour: 8 });
  });

  it('REQ-COMM-014 AC1: nextWindowOpenAt returns the instant itself when open and the next 08:00 otherwise', () => {
    expect(nextWindowOpenAt('2026-01-15T15:00:00Z', NY)).toBe('2026-01-15T15:00:00Z');
    expect(nextWindowOpenAt('2026-01-16T02:00:00Z', NY)).toBe('2026-01-16T13:00:00Z');
    expect(nextWindowOpenAt('2026-01-15T15:30:00Z', KOLKATA)).toBe('2026-01-16T02:30:00Z');
  });

  it('REQ-COMM-014 AC2: an expired-before-open decision becomes owned quiet-hours-expiry work for a named human', () => {
    const decision = at('2026-01-16T02:00:00Z', { expiresAt: '2026-01-16T12:00:00Z' });
    const request = {
      tenantId: 'northwind-synthetic',
      threadId: 'thread-synthetic-001',
      subjectRef: 'person:synthetic-patient-001',
      intentKey: 'intent:synthetic-001',
      decision,
      openedAt: '2026-01-16T02:00:00Z',
      ownerRef: 'staff:synthetic-guide-1',
      evidenceRefs: ['intent:synthetic-001'],
    };
    const work = quietHoursExpiryWork(request);
    expect(work).toMatchObject({
      kind: 'quiet-hours-expiry',
      ownerHint: 'staff:synthetic-guide-1',
      threadId: 'thread-synthetic-001',
      risk: 'elevated',
    });
    expect(work.reason).toContain(QUIET_HOURS_POLICY_VERSION);
    expect(quietHoursExpiryWork(request).idempotencyKey).toBe(work.idempotencyKey);
    expect(() =>
      quietHoursExpiryWork({ ...request, decision: at('2026-01-16T02:00:00Z') }),
    ).toThrow(QuietHoursError);
    expect(() => quietHoursExpiryWork({ ...request, ownerRef: '' })).toThrow(QuietHoursError);
  });
});

/**
 * Recipient-local quiet hours (WP-044). Contract: docs/contracts/thread-api-v2.md
 * and the frozen `EvaluateSendWindow` shape in v2-contract.ts.
 *
 * The send window is recipient-local `[08:00, 21:00)` — inclusive/exclusive to the
 * minute — computed from the consent state's IANA zone at the attempt instant, so
 * every retry and failover is re-evaluated at its own instant. An unknown zone
 * fails closed. Deferral never stops an SLA clock (clocks belong to the WorkItem
 * engine); an expiry before the next open minute is a closed state the caller
 * turns into owned `quiet-hours-expiry` work, never a stale send.
 */

import type { WorkItemRisk } from '@practicehub/events';

import {
  QUIET_HOURS_POLICY_VERSION,
  type EvaluateSendWindow,
  type QuietHoursOverride,
  type SendPurpose,
  type SendWindowDecision,
  type SendWindowInput,
  type VisibleWorkRequest,
} from './v2-contract.js';

export class QuietHoursError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'QuietHoursError';
  }
}

/** Minute-of-day bounds of the frozen window: 08:00 inclusive, 21:00 exclusive. */
export const SEND_WINDOW_OPEN_MINUTE = 8 * 60;
export const SEND_WINDOW_CLOSE_MINUTE = 21 * 60;

const overrideRoles: readonly QuietHoursOverride['approverRole'][] = [
  'practice-manager',
  'compliance-privacy-officer',
];
/** Purposes an approved override may open; marketing is never opened. */
const overridePurposes: readonly SendPurpose[] = ['operations', 'treatment'];

/** Explicit offset/Z required: a zone-less timestamp would parse in host-local time. */
const instantPattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Offset-style identifiers are accepted by Intl but are not IANA zones. */
const offsetZonePattern = /^[+\-−]|^(?:GMT|UTC)[+-]/i;
const MINUTE_MS = 60_000;
/** Search bound for the next open minute; a real zone reopens within ~1 day. */
const MAX_SCAN_MINUTES = 3 * 24 * 60;

function parseInstant(value: string, label: string): number {
  if (!instantPattern.test(value)) {
    throw new QuietHoursError(`${label} must be an ISO instant with Z or offset`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new QuietHoursError(`${label} is not a valid instant`);
  return ms;
}

const isoOf = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

type ClockReader = (ms: number) => { readonly hour: number; readonly minute: number };

/** A minute-precision local clock reader for an IANA zone; null when the zone is unknown. */
export function recipientClockReader(timeZone: string): ClockReader | null {
  if (timeZone.trim() === '' || timeZone !== timeZone.trim()) return null;
  if (offsetZonePattern.test(timeZone)) return null;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  return (ms: number) => {
    const parts = format.formatToParts(new Date(ms));
    const hour = Number(parts.find((part) => part.type === 'hour')?.value);
    const minute = Number(parts.find((part) => part.type === 'minute')?.value);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) {
      throw new QuietHoursError('local clock could not be derived');
    }
    return { hour: hour === 24 ? 0 : hour, minute };
  };
}

function insideWindow(clock: { readonly hour: number; readonly minute: number }): boolean {
  const minuteOfDay = clock.hour * 60 + clock.minute;
  return minuteOfDay >= SEND_WINDOW_OPEN_MINUTE && minuteOfDay < SEND_WINDOW_CLOSE_MINUTE;
}

/**
 * The earliest instant >= `fromMs` whose recipient-local clock is inside the
 * window. Scans whole minutes on the real timeline, so DST gaps/folds (23/25-hour
 * days) are honoured rather than assuming a fixed-length day.
 */
function nextOpenMs(read: ClockReader, fromMs: number): number {
  if (insideWindow(read(fromMs))) return fromMs;
  let candidate = Math.ceil(fromMs / MINUTE_MS) * MINUTE_MS;
  for (let step = 0; step <= MAX_SCAN_MINUTES; step += 1) {
    if (insideWindow(read(candidate))) return candidate;
    candidate += MINUTE_MS;
  }
  throw new QuietHoursError('no open send window found within the search bound');
}

/** Earliest allowed instant at or after `instant` for a zone; null for an unknown zone. */
export function nextWindowOpenAt(instant: string, timeZone: string): string | null {
  const read = recipientClockReader(timeZone);
  if (read === null) return null;
  return isoOf(nextOpenMs(read, parseInstant(instant, 'instant')));
}

function overrideOpens(
  override: QuietHoursOverride | null,
  purpose: SendPurpose,
  instantMs: number,
): boolean {
  if (override === null) return false;
  if (
    override.justificationRef.trim() === '' ||
    override.approverRef.trim() === '' ||
    !overrideRoles.includes(override.approverRole)
  ) {
    throw new QuietHoursError(
      'quiet-hours override requires a justification and a practice-manager or compliance-privacy-officer approver',
    );
  }
  // An approval recorded after the attempt cannot authorize it.
  if (parseInstant(override.approvedAt, 'override.approvedAt') > instantMs) return false;
  return overridePurposes.includes(purpose);
}

/** Signature-exact `EvaluateSendWindow` (v2-contract). */
export const evaluateSendWindow: EvaluateSendWindow = (
  input: SendWindowInput,
): SendWindowDecision => {
  const instantMs = parseInstant(input.instant, 'instant');
  const expiresMs = input.expiresAt === null ? null : parseInstant(input.expiresAt, 'expiresAt');
  const decide = (
    state: SendWindowDecision['state'],
    clock: { readonly hour: number; readonly minute: number } | null,
    nextOpenAt: string | null,
  ): SendWindowDecision => ({
    state,
    localHour: clock?.hour ?? null,
    localMinute: clock?.minute ?? null,
    nextOpenAt,
    policyVersion: QUIET_HOURS_POLICY_VERSION,
  });

  const read = recipientClockReader(input.timeZone);
  if (read === null) return decide('invalid-timezone', null, null);
  const clock = read(instantMs);
  if (expiresMs !== null && expiresMs <= instantMs) return decide('expired', clock, null);
  if (insideWindow(clock)) return decide('open', clock, null);
  if (input.urgency === 'urgent' && input.purpose === 'treatment') {
    return decide('open', clock, null);
  }
  if (overrideOpens(input.override, input.purpose, instantMs)) return decide('open', clock, null);
  const openMs = nextOpenMs(read, instantMs);
  if (expiresMs !== null && expiresMs <= openMs) return decide('expired-before-open', clock, null);
  return decide('deferred', clock, isoOf(openMs));
};

/**
 * Owned work for content that would expire before the window reopens
 * (REQ-COMM-014 AC2): a named human owner gets an alternate-channel or
 * direct-service task instead of a stale send. Deterministic idempotency key.
 */
export function quietHoursExpiryWork(input: {
  readonly tenantId: string;
  readonly threadId: string | null;
  readonly subjectRef: string | null;
  readonly intentKey: string;
  readonly decision: SendWindowDecision;
  readonly openedAt: string;
  readonly ownerRef: string;
  readonly evidenceRefs: readonly string[];
  readonly risk?: WorkItemRisk;
}): VisibleWorkRequest {
  if (input.decision.state !== 'expired-before-open' && input.decision.state !== 'expired') {
    throw new QuietHoursError('quiet-hours expiry work requires an expired window decision');
  }
  if (input.ownerRef.trim() === '' || input.intentKey.trim() === '') {
    throw new QuietHoursError('quiet-hours expiry work requires a named owner and intent key');
  }
  parseInstant(input.openedAt, 'openedAt');
  return {
    tenantId: input.tenantId,
    kind: 'quiet-hours-expiry',
    idempotencyKey: JSON.stringify([input.tenantId, 'quiet-hours-expiry', input.intentKey]),
    threadId: input.threadId,
    subjectRef: input.subjectRef,
    reason: `${input.decision.state} under ${input.decision.policyVersion}: alternate channel or direct service required`,
    evidenceRefs: input.evidenceRefs,
    risk: input.risk ?? 'elevated',
    openedAt: input.openedAt,
    ownerHint: input.ownerRef,
  };
}

/**
 * Pure public text for one activation transition outcome.
 * Displayed, refused, and pending are not acceptance and not activation.
 * The command port and the view rebind remain later work.
 */

const SENDING_TEXT = 'Transition request in progress. Displayed states are unchanged.';
const DISPLAYED_TEXT = 'Request accepted; the refreshed snapshot is displayed.';
const REFRESH_FAILED_TEXT =
  'Request accepted, but snapshot refresh failed. Displayed states are unchanged; refresh before another request.';
const REFUSED_TEXT = 'Request refused.';
const PENDING_TEXT = 'Request pending.';
const UNKNOWN_TEXT =
  'Transition request failed; its outcome is unknown. Displayed states are unchanged. Refresh before another request.';
const UNCHANGED_TAIL = ' Displayed states are unchanged.';

export interface ActivationOutcomeProjectedV1 {
  readonly status: 'sending' | 'displayed' | 'refresh-failed' | 'refused' | 'pending' | 'unknown';
  readonly publicText: string;
  readonly error: boolean;
  readonly requiresRefresh: boolean;
  readonly clearSubmitted: boolean;
}

export interface ActivationOutcomeInvalidV1 {
  readonly status: 'invalid';
  readonly code: 'invalid-outcome';
}

export type ActivationOutcomeMessageV1 = ActivationOutcomeProjectedV1 | ActivationOutcomeInvalidV1;

function invalid(): ActivationOutcomeInvalidV1 {
  return Object.freeze({ status: 'invalid', code: 'invalid-outcome' });
}

function isKind(
  value: unknown,
): value is 'sending' | 'accepted' | 'refused' | 'pending' | 'unknown' {
  return (
    value === 'sending' ||
    value === 'accepted' ||
    value === 'refused' ||
    value === 'pending' ||
    value === 'unknown'
  );
}

function reasonList(value: unknown): readonly string[] | undefined {
  try {
    if (!Array.isArray(value)) {
      return undefined;
    }
    const copied: string[] = [];
    for (const reason of value) {
      if (typeof reason !== 'string') {
        return undefined;
      }
      copied.push(reason);
    }
    return copied;
  } catch {
    return undefined;
  }
}

function suffix(reasons: readonly string[]): string {
  return reasons.length > 0 ? ` ${reasons.join(' ')}` : '';
}

function projected(
  status: ActivationOutcomeProjectedV1['status'],
  publicText: string,
  error: boolean,
  requiresRefresh: boolean,
  clearSubmitted: boolean,
): ActivationOutcomeProjectedV1 {
  return Object.freeze({ status, publicText, error, requiresRefresh, clearSubmitted });
}

export function projectActivationConsoleOutcomeMessageV1(
  status: unknown,
  refreshSucceeded: unknown,
  reasons: unknown,
): ActivationOutcomeMessageV1 {
  try {
    const copied = reasonList(reasons);
    if (!isKind(status) || typeof refreshSucceeded !== 'boolean' || copied === undefined) {
      return invalid();
    }
    if (status === 'sending') {
      return projected('sending', SENDING_TEXT, false, false, false);
    }
    if (status === 'accepted') {
      if (refreshSucceeded) {
        return projected('displayed', `${DISPLAYED_TEXT}${suffix(copied)}`, false, false, true);
      }
      return projected('refresh-failed', REFRESH_FAILED_TEXT, true, true, false);
    }
    if (status === 'refused') {
      return projected(
        'refused',
        `${REFUSED_TEXT}${suffix(copied)}${UNCHANGED_TAIL}`,
        true,
        false,
        true,
      );
    }
    if (status === 'pending') {
      return projected(
        'pending',
        `${PENDING_TEXT}${suffix(copied)}${UNCHANGED_TAIL}`,
        false,
        true,
        false,
      );
    }
    return projected('unknown', UNKNOWN_TEXT, true, true, false);
  } catch {
    return invalid();
  }
}

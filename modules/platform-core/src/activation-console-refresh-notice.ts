/**
 * Pure projection of the public text the mounted view shows for a snapshot refresh.
 * This does not load a snapshot, call a port, or import another activation package.
 * FWD: the snapshot load.
 */

const refreshingText = 'Refreshing activation snapshot\u2026';
const refreshedText = 'Activation snapshot refreshed.';
const failedText =
  'Snapshot refresh failed. Displayed states are unchanged; refresh before another request.';

export type ActivationConsoleRefreshNoticeV1 =
  | {
      readonly status: 'refreshing';
      readonly publicText: typeof refreshingText;
      readonly error: false;
    }
  | {
      readonly status: 'refreshed';
      readonly publicText: typeof refreshedText;
      readonly error: false;
      readonly requiresRefresh: false;
    }
  | {
      readonly status: 'failed';
      readonly publicText: typeof failedText;
      readonly error: true;
      readonly requiresRefresh: true;
    }
  | { readonly status: 'refused'; readonly code: 'invalid-notice' };

const invalidNotice: { readonly status: 'refused'; readonly code: 'invalid-notice' } =
  Object.freeze({
    status: 'refused',
    code: 'invalid-notice',
  });

/** `starting` omits requiresRefresh. Success clears the latch. Failure sets it. */
export function projectActivationConsoleRefreshNoticeV1(
  phase: unknown,
): ActivationConsoleRefreshNoticeV1 {
  if (phase === 'starting')
    return { status: 'refreshing', publicText: refreshingText, error: false };
  if (phase === 'refreshed') {
    return { status: 'refreshed', publicText: refreshedText, error: false, requiresRefresh: false };
  }
  if (phase === 'failed')
    return { status: 'failed', publicText: failedText, error: true, requiresRefresh: true };
  return invalidNotice;
}

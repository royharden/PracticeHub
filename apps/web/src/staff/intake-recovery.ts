import { StaffApiError } from './api.js';
import type { StaffDocumentResult, StaffIntakeRequest, StaffIntakeResult } from './api.js';

/**
 * Fictional form default. Filing quarantines a document under the attribute names it can observe
 * and refuses one with none, so the unchanged form must carry `name:` marker lines.
 */
export const syntheticDocumentText = [
  'patient-name: Synthetic Test Person',
  'date-of-birth: 1970-01-01',
  'Synthetic intake document for local workflow verification.',
].join('\n');

/**
 * Staff intake request identity and uncertainty. A pending intake is resolved only by its own
 * authoritative submit/document outcome; generic queue/audit readbacks never resolve it. The
 * payload is intake content, so it stays in memory: a page reload loses it.
 */
export interface IntakeRecovery {
  readonly requestId: string;
  /** Set exactly when an intake with `requestId` has an unconfirmed outcome. */
  readonly pending: StaffIntakeRequest | undefined;
  /** Writes stay disabled while any outcome, intake or file/sign/withdraw, is unconfirmed. */
  readonly uncertain: boolean;
}

export type IntakeOutcome =
  | { readonly kind: 'submitted'; readonly document: StaffDocumentResult }
  | { readonly kind: 'declined' }
  /** The server proves this payload was never accepted, so nothing was committed. */
  | { readonly kind: 'rejected'; readonly message: string }
  /** The server will not serve this identity, but stored records may already exist for it. */
  | { readonly kind: 'held'; readonly message: string }
  | { readonly kind: 'unconfirmed'; readonly message: string };

export interface IntakePort {
  submit(request: StaffIntakeRequest): Promise<StaffIntakeResult>;
  document(documentId: string): Promise<StaffDocumentResult>;
}

export type RecoveryEvent =
  | {
      readonly type: 'outcome';
      readonly request: StaffIntakeRequest;
      readonly outcome: IntakeOutcome;
      readonly freshRequestId: string;
    }
  | { readonly type: 'failed' }
  | { readonly type: 'readback-confirmed' }
  | { readonly type: 'reset'; readonly freshRequestId: string };

const unconfirmed = 'The operation could not be confirmed.';

/**
 * Allow-list of submit refusal code/status pairs. invalid-request and too-large are raised before the service
 * transaction from the payload alone, so the identical payload cannot have committed earlier.
 * refused and not-found are final for this identity, so nothing here offers Recover. They can come
 * from stored rows (the prior-intake branch of submit), and refused also covers a capability
 * denial; the code does not say which, so they do not show that nothing was committed. Every other
 * code, including unauthorized, csrf-refused and dependency-unavailable, says nothing about the
 * earlier write. A known code with an inconsistent HTTP status also leaves the write unconfirmed.
 */
function refusal(caught: unknown): IntakeOutcome {
  if (!(caught instanceof StaffApiError)) return { kind: 'unconfirmed', message: unconfirmed };
  if (
    (caught.code === 'invalid-request' && (caught.status === 400 || caught.status === 415)) ||
    (caught.code === 'too-large' && caught.status === 413)
  )
    return { kind: 'rejected', message: caught.message };
  if (
    (caught.code === 'refused' && caught.status === 403) ||
    (caught.code === 'not-found' && caught.status === 404)
  )
    return { kind: 'held', message: caught.message };
  return { kind: 'unconfirmed', message: caught.message };
}

/** Submits and reads back one intake. Never throws: every failure becomes an outcome. */
export async function resolveIntake(
  port: IntakePort,
  request: StaffIntakeRequest,
): Promise<IntakeOutcome> {
  let result: StaffIntakeResult;
  try {
    result = await port.submit(request);
  } catch (caught) {
    return refusal(caught);
  }
  // The server declines only a request that itself withheld collection consent. A declined body
  // for a consented request proves nothing about an earlier commit, so the intake stays pending.
  if (result?.outcome === 'declined' && request.collectionConsent === false)
    return { kind: 'declined' };
  if (result?.outcome !== 'submitted' || result.documentId === undefined)
    return { kind: 'unconfirmed', message: 'Intake response did not confirm a document.' };
  try {
    return { kind: 'submitted', document: await port.document(result.documentId) };
  } catch (caught) {
    // Submit succeeded, so a document refusal is not a refusal of the intake. Retrying the same
    // identity reaches the same stored records and reports their refusal through submit.
    return {
      kind: 'unconfirmed',
      message: caught instanceof StaffApiError ? caught.message : unconfirmed,
    };
  }
}

export function initialRecovery(requestId: string): IntakeRecovery {
  return { requestId, pending: undefined, uncertain: false };
}

/** A pending intake always wins, so one request identity can never carry a second payload. */
export function intakeRequest(
  state: IntakeRecovery,
  fields: Omit<StaffIntakeRequest, 'requestId'>,
): StaffIntakeRequest {
  return state.pending ?? { ...fields, requestId: state.requestId };
}

export function mayReset(state: IntakeRecovery): boolean {
  return !state.uncertain && state.pending === undefined;
}

export function recoveryReducer(state: IntakeRecovery, event: RecoveryEvent): IntakeRecovery {
  switch (event.type) {
    case 'outcome':
      if (event.outcome.kind === 'unconfirmed')
        return { ...state, pending: event.request, uncertain: true };
      // A submitted identity stays with its document until the explicit reset. Any other
      // resolved identity is retired, so the next submission cannot reuse it.
      return {
        requestId: event.outcome.kind === 'submitted' ? state.requestId : event.freshRequestId,
        pending: undefined,
        uncertain: false,
      };
    case 'failed':
      return { ...state, uncertain: true };
    case 'readback-confirmed':
      return { ...state, uncertain: state.pending !== undefined };
    case 'reset':
      return mayReset(state) ? initialRecovery(event.freshRequestId) : state;
  }
}

export function outcomeMessage(outcome: IntakeOutcome): string {
  switch (outcome.kind) {
    case 'submitted':
      return 'Intake submitted. Review the document before filing.';
    case 'declined':
      return 'Collection consent declined. Intake was not submitted.';
    case 'rejected':
      return `${outcome.message} Nothing was recorded. Correct the details to submit a new intake.`;
    case 'held':
      return `${outcome.message} A record may already exist for this intake, and it cannot be opened here. Check the work queue and audit before submitting a new intake.`;
    case 'unconfirmed':
      return outcome.message;
  }
}

/** Reloading drops a pending intake's identity, and a later submit would be a new intake. */
export function warnBeforeLeaving(target: {
  addEventListener(type: 'beforeunload', listener: (event: Event) => void): void;
  removeEventListener(type: 'beforeunload', listener: (event: Event) => void): void;
}): () => void {
  const warn = (event: Event) => event.preventDefault();
  target.addEventListener('beforeunload', warn);
  return () => target.removeEventListener('beforeunload', warn);
}

/** The outcome stays visible when the records could not be read afterwards. */
export function readbackFailureMessage(outcome: IntakeOutcome): string {
  return `${outcomeMessage(outcome)} The work queue and audit could not be refreshed.`;
}

/** What the operator must do next while writes are disabled; empty when nothing is blocked. */
export function nextStep(state: IntakeRecovery): string {
  if (state.pending !== undefined)
    return 'The intake outcome is unconfirmed. Select Recover intake, reconnecting first if the session is unavailable. Other changes stay disabled until then.';
  return state.uncertain ? 'Refresh authoritative records before another change.' : '';
}

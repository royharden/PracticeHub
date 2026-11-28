/**
 * Pure projection of the WP-077 view r2 draft-retention rules.
 * The view still owns that behavior inline. This function calls no port
 * and does not perform a refresh. A synthetic refresh tag is input to the
 * projection only; it is not an authoritative server response.
 * FWD: the real refresh port, the host entrypoint, and the later view rebind.
 */

export type ActivationConsoleDraftDispositionV1 =
  'unsent' | 'accepted' | 'pending' | 'unknown' | 'refused';

export interface ActivationConsoleRetainedDraftV1 {
  readonly target: string;
  readonly evidence: string;
  readonly approvals: string;
  readonly disposition: ActivationConsoleDraftDispositionV1;
}

export interface ActivationConsoleDraftMapV1 {
  readonly drafts: Readonly<Record<string, ActivationConsoleRetainedDraftV1>>;
  readonly replayGuard: boolean;
}

/** Module ids still present after a succeeded refresh tag. Presence only; not authority. */
export interface ActivationConsoleRefreshSnapshotV1 {
  readonly moduleIds: readonly string[];
}

export type ActivationConsoleTaggedRefreshV1 =
  | {
      readonly tag:
        'another-module-action' | 'retarget' | 'refusal' | 'same-tenant' | 'failed' | 'mismatched';
      readonly reason?: string;
    }
  | {
      readonly tag: 'succeeded';
      readonly snapshot: ActivationConsoleRefreshSnapshotV1;
      readonly reason?: string;
      readonly synthetic?: boolean;
    };

/**
 * Ceiling for every caller of this projection.
 * `syntheticRefreshIsAuthoritativeServerResponse` stays false.
 * `callsAPort` stays false.
 */
export const activationConsoleRefreshClearanceCeilingV1 = Object.freeze({
  syntheticRefreshIsAuthoritativeServerResponse: false as const,
  callsAPort: false as const,
});

function copyDraft(draft: ActivationConsoleRetainedDraftV1): ActivationConsoleRetainedDraftV1 {
  return {
    target: draft.target,
    evidence: draft.evidence,
    approvals: draft.approvals,
    disposition: draft.disposition,
  };
}

/**
 * Returns the next draft map. Failed and mismatched tags return the previous
 * map, including its replay guard. Other non-succeeded tags also return that
 * map, so unsent drafts stay. Only a succeeded tag drops modules missing from
 * its snapshot and removes submitted accepted, pending, or unknown drafts that
 * are still present. A refused draft stays while its module remains. The
 * refresh reason is never copied onto the result.
 */
export function projectActivationConsoleRefreshClearanceV1(
  previous: ActivationConsoleDraftMapV1,
  refresh: ActivationConsoleTaggedRefreshV1,
): ActivationConsoleDraftMapV1 {
  if (refresh.tag !== 'succeeded') return previous;
  const present = new Set(refresh.snapshot.moduleIds);
  const drafts: Record<string, ActivationConsoleRetainedDraftV1> = {};
  for (const moduleId of Object.keys(previous.drafts)) {
    if (!present.has(moduleId)) continue;
    const draft = previous.drafts[moduleId];
    if (draft === undefined) continue;
    if (
      draft.disposition === 'accepted' ||
      draft.disposition === 'pending' ||
      draft.disposition === 'unknown'
    ) {
      continue;
    }
    // Ordinary assignment treats __proto__ as the prototype setter. Keep every id,
    // including that one, as an own enumerable data property.
    Object.defineProperty(drafts, moduleId, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: copyDraft(draft),
    });
  }
  return { drafts, replayGuard: false };
}

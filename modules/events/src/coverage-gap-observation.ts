/**
 * Observes the real on-call owner and coverage gaps for one window.
 * An observation is not a page, a vacated slot, or a published rotation.
 */

import {
  detectCoverageGaps,
  resolveOnCall,
  type CoverageGap,
  type OnCallResolution,
  type OnCallSlot,
} from './oncall.js';

export interface CoverageGapObservationInput {
  readonly atIso: unknown;
  readonly fromIso: unknown;
  readonly toIso: unknown;
  readonly requiredServiceScope?: unknown;
}

export interface CoverageGapObserved {
  readonly status: 'observed';
  readonly resolution: OnCallResolution | null;
  readonly gaps: readonly CoverageGap[];
}

export interface CoverageGapRefused {
  readonly status: 'refused';
  readonly code: 'invalid-window';
}

export type CoverageGapObservation = CoverageGapObserved | CoverageGapRefused;

function refused(): CoverageGapRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-window' });
}

function scopeOf(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

export function observeCoverageGap(
  slots: readonly OnCallSlot[],
  input: CoverageGapObservationInput,
): CoverageGapObservation {
  if (
    typeof input.atIso !== 'string' ||
    typeof input.fromIso !== 'string' ||
    typeof input.toIso !== 'string'
  ) {
    return refused();
  }
  const requiredServiceScope = scopeOf(input.requiredServiceScope);
  if (requiredServiceScope === null) return refused();
  const scope = requiredServiceScope === undefined ? {} : { requiredServiceScope };

  try {
    const resolution = resolveOnCall(slots, { atIso: input.atIso, ...scope });
    const gaps = detectCoverageGaps(slots, {
      fromIso: input.fromIso,
      toIso: input.toIso,
      ...scope,
    });
    return Object.freeze({
      status: 'observed',
      resolution:
        resolution === null
          ? null
          : Object.freeze({
              ownerRef: resolution.ownerRef,
              slotId: resolution.slotId,
              viaOverride: resolution.viaOverride,
            }),
      gaps: Object.freeze(
        gaps.map((gap) =>
          Object.freeze({
            gapStart: gap.gapStart,
            gapEnd: gap.gapEnd,
            reason: gap.reason,
          }),
        ),
      ),
    });
  } catch {
    return refused();
  }
}

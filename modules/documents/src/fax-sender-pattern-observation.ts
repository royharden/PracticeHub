/**
 * Observes when repeated unmatched fax senders cross the outreach threshold.
 * An unknown outcome is refused before that call.
 * A grammar or threshold error becomes a refusal with no exception text.
 * This does not confirm a route or attach a chart.
 */

import { DocumentError } from './document.js';
import * as fax from './fax-routing.js';

const knownOutcomes = ['matched', 'unmatched', 'unidentifiable'] as const;

export type FaxSenderPatternObservation =
  | {
      readonly status: 'observed';
      readonly patternCount: number;
      readonly flagPracticeManagerOutreach: boolean;
      readonly matchPolicyUnchanged: true;
      readonly perSenderNoteRef: string | null;
    }
  | { readonly status: 'refused'; readonly code: 'invalid-sender-pattern' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-sender-pattern' } =
  Object.freeze({
    status: 'refused',
    code: 'invalid-sender-pattern',
  });

type FaxSenderPatternInput = Parameters<typeof fax.evaluateFaxSenderPattern>[0];

function isKnownOutcome(value: unknown): value is fax.FaxSenderOutcome {
  if (typeof value !== 'object' || value === null) return false;
  const outcome = (value as { readonly outcome?: unknown }).outcome;
  return typeof outcome === 'string' && (knownOutcomes as readonly string[]).includes(outcome);
}

function hasKnownOutcomes(value: unknown): value is FaxSenderPatternInput {
  if (typeof value !== 'object' || value === null) return false;
  const outcomes = (value as { readonly outcomes?: unknown }).outcomes;
  return Array.isArray(outcomes) && outcomes.every(isKnownOutcome);
}

export function observeFaxSenderPattern(input: unknown): FaxSenderPatternObservation {
  if (!hasKnownOutcomes(input)) return refused;
  try {
    const pattern = fax.evaluateFaxSenderPattern(input);
    return Object.freeze({
      status: 'observed',
      patternCount: pattern.patternCount,
      flagPracticeManagerOutreach: pattern.flagPracticeManagerOutreach,
      matchPolicyUnchanged: pattern.matchPolicyUnchanged,
      perSenderNoteRef: pattern.perSenderNoteRef ?? null,
    });
  } catch (error) {
    if (error instanceof DocumentError) return refused;
    throw error;
  }
}

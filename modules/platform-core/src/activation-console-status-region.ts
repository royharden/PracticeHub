/**
 * Pure status region for the activation console.
 * The alert repeats the status text. It is not a second outcome.
 * This function does not report a transition or a refresh.
 */

const INITIAL_TEXT = 'Choose a module transition to request.';
const HELP_TEXT =
  'Enter existing IDs, separated by commas or new lines. IDs do not establish approval or authority; the server validates every request.';

export interface ActivationStatusRegionProjectedV1 {
  readonly status: 'region';
  readonly publicText: string;
  readonly alert: boolean;
}

export interface ActivationStatusRegionRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-region';
}

export type ActivationStatusRegionV1 =
  | ActivationStatusRegionProjectedV1
  | ActivationStatusRegionRefusedV1;

function refused(): ActivationStatusRegionRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-region' });
}

function region(publicText: string, alert: boolean): ActivationStatusRegionProjectedV1 {
  return Object.freeze({ status: 'region', publicText, alert });
}

function isKind(value: unknown): value is 'initial' | 'help' | 'status' {
  return value === 'initial' || value === 'help' || value === 'status';
}

export function projectActivationConsoleStatusRegionV1(
  kind: unknown,
  error: unknown,
  text: unknown,
): ActivationStatusRegionV1 {
  try {
    if (!isKind(kind) || typeof error !== 'boolean') {
      return refused();
    }
    if (kind === 'initial') {
      return region(INITIAL_TEXT, false);
    }
    if (kind === 'help') {
      return region(HELP_TEXT, false);
    }
    if (typeof text !== 'string') {
      return refused();
    }
    return region(text, error);
  } catch {
    return refused();
  }
}

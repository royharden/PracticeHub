/** Pure activation form seed and submit latch. Selectable confers no execution authority. */

export interface ActivationConsoleControlTransitionV1 {
  readonly targetState: string;
  readonly permitted: boolean;
}

export interface ActivationConsoleControlSeedV1 {
  readonly target: string;
  readonly evidence: '';
  readonly approvals: '';
}

export interface ActivationConsoleControlSubmitV1 {
  readonly requiresRefresh: boolean;
  readonly selectedTarget: string;
  readonly transitions: readonly ActivationConsoleControlTransitionV1[];
}

export type ActivationConsoleControlDecisionV1 =
  | { readonly status: 'selectable'; readonly targetState: string }
  | {
      readonly status: 'blocked';
      readonly code: 'refresh-required' | 'unavailable';
      readonly publicText: string;
    }
  | { readonly status: 'blocked'; readonly code: 'invalid-control' };

const refreshText = 'Refresh the activation snapshot before another request.';
const unavailableText = 'This transition is unavailable. Refresh the snapshot for current choices.';

const emptySeed = (): ActivationConsoleControlSeedV1 => ({
  target: '',
  evidence: '',
  approvals: '',
});

const invalid = (): ActivationConsoleControlDecisionV1 => ({
  status: 'blocked',
  code: 'invalid-control',
});

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Returns the first own transition whose permitted value is true.
 * Evidence and approvals stay empty. Preview reasons are not copied.
 */
export function seedActivationConsoleControlV1(
  transitions: readonly ActivationConsoleControlTransitionV1[],
): ActivationConsoleControlSeedV1 {
  try {
    if (!Array.isArray(transitions)) return emptySeed();
    for (let index = 0; index < transitions.length; index += 1) {
      if (!Object.hasOwn(transitions, index)) continue;
      const entry = transitions[index];
      if (!isPlain(entry) || own(entry, 'permitted') !== true) continue;
      const targetState = own(entry, 'targetState');
      if (typeof targetState !== 'string') continue;
      return { target: targetState, evidence: '', approvals: '' };
    }
    return emptySeed();
  } catch {
    return emptySeed();
  }
}

/**
 * Stops before any evidence check. A refresh latch wins over a permitted target.
 * A non-boolean control value becomes invalid-control and copies no preview text.
 */
export function submitActivationConsoleControlV1(
  input: ActivationConsoleControlSubmitV1,
): ActivationConsoleControlDecisionV1 {
  try {
    if (!isPlain(input) || !Object.hasOwn(input, 'requiresRefresh')) return invalid();
    const requiresRefresh = input.requiresRefresh;
    if (typeof requiresRefresh !== 'boolean') return invalid();
    if (!Object.hasOwn(input, 'selectedTarget'))
      return requiresRefresh
        ? { status: 'blocked', code: 'refresh-required', publicText: refreshText }
        : { status: 'blocked', code: 'unavailable', publicText: unavailableText };
    const selectedTarget = input.selectedTarget;
    if (typeof selectedTarget !== 'string') return invalid();
    if (!Object.hasOwn(input, 'transitions') || !Array.isArray(input.transitions)) return invalid();
    const blank = selectedTarget.trim() === '';
    let permitted: boolean | undefined;
    let targetState: string | undefined;
    if (!blank) {
      for (let index = 0; index < input.transitions.length; index += 1) {
        if (!Object.hasOwn(input.transitions, index)) continue;
        const entry = input.transitions[index];
        if (!isPlain(entry) || own(entry, 'targetState') !== selectedTarget) continue;
        const flag = own(entry, 'permitted');
        if (typeof flag !== 'boolean') return invalid();
        permitted = flag;
        targetState = selectedTarget;
        break;
      }
    }
    if (requiresRefresh) {
      return { status: 'blocked', code: 'refresh-required', publicText: refreshText };
    }
    if (blank || permitted !== true || targetState === undefined) {
      return { status: 'blocked', code: 'unavailable', publicText: unavailableText };
    }
    return { status: 'selectable', targetState };
  } catch {
    return invalid();
  }
}

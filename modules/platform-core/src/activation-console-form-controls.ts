/** Pure activation form control projection. Enabled is not dispatch. */

export interface ActivationConsoleFormTransitionV1 {
  readonly targetState: string;
  readonly permitted: boolean;
  readonly requiredEvidence: readonly string[];
  readonly requiredApprovals: readonly string[];
}

export interface ActivationConsoleFormControlsInputV1 {
  readonly draftTarget: string;
  readonly requiresRefresh: boolean;
  readonly busy: boolean;
  readonly transitions: readonly ActivationConsoleFormTransitionV1[];
}

export interface ActivationConsoleFormOptionV1 {
  readonly targetState: string;
  readonly disabled: boolean;
}

export type ActivationConsoleFormControlsV1 =
  | {
      readonly status: 'projected';
      readonly selectDisabled: boolean;
      readonly options: readonly ActivationConsoleFormOptionV1[];
      readonly evidenceRequired: boolean;
      readonly approvalsRequired: boolean;
      readonly submitDisabled: boolean;
      readonly fieldsetDisabled: boolean;
    }
  | { readonly status: 'refused'; readonly code: 'invalid-controls' };

const refused = (): ActivationConsoleFormControlsV1 => ({
  status: 'refused',
  code: 'invalid-controls',
});

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requirementLength(entry: Record<string, unknown>, key: string): number | undefined {
  if (!Object.hasOwn(entry, key)) return 0;
  const value = entry[key];
  if (value === undefined) return 0;
  return Array.isArray(value) ? value.length : undefined;
}

/**
 * Projects select, option, requirement, submit, and fieldset flags.
 * A non-boolean control or a requirements value that is not an array is refused.
 * Preview reasons are not copied.
 */
export function projectActivationConsoleFormControlsV1(
  input: ActivationConsoleFormControlsInputV1,
): ActivationConsoleFormControlsV1 {
  try {
    if (!isPlain(input)) return refused();
    if (!Object.hasOwn(input, 'requiresRefresh') || typeof input.requiresRefresh !== 'boolean')
      return refused();
    if (!Object.hasOwn(input, 'busy') || typeof input.busy !== 'boolean') return refused();
    if (!Object.hasOwn(input, 'draftTarget') || typeof input.draftTarget !== 'string')
      return refused();
    if (!Object.hasOwn(input, 'transitions') || !Array.isArray(input.transitions)) return refused();
    const options: ActivationConsoleFormOptionV1[] = [];
    let matched = false;
    let matchedPermitted = false;
    let evidenceLength = 0;
    let approvalLength = 0;
    for (let index = 0; index < input.transitions.length; index += 1) {
      if (!Object.hasOwn(input.transitions, index)) continue;
      const entry = input.transitions[index];
      if (!isPlain(entry)) return refused();
      const targetState = Object.hasOwn(entry, 'targetState') ? entry['targetState'] : undefined;
      const permitted = Object.hasOwn(entry, 'permitted') ? entry['permitted'] : undefined;
      if (typeof targetState !== 'string' || typeof permitted !== 'boolean') return refused();
      const evidence = requirementLength(entry, 'requiredEvidence');
      const approvals = requirementLength(entry, 'requiredApprovals');
      if (evidence === undefined || approvals === undefined) return refused();
      options.push({ targetState, disabled: permitted !== true });
      if (!matched && targetState === input.draftTarget) {
        matched = true;
        matchedPermitted = permitted;
        evidenceLength = evidence;
        approvalLength = approvals;
      }
    }
    return {
      status: 'projected',
      selectDisabled: options.every((option) => option.disabled),
      options,
      evidenceRequired: matched && evidenceLength > 0,
      approvalsRequired: matched && approvalLength > 0,
      submitDisabled: !matched || !matchedPermitted || input.requiresRefresh,
      fieldsetDisabled: input.busy,
    };
  } catch {
    return refused();
  }
}

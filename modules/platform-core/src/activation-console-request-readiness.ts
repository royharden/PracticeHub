/**
 * Pure pre-submit check for the activation console view.
 * Ready is not dispatch, acceptance, or execution authority.
 * This function calls no port and does not evaluate a capability transition.
 */

export const activationConsoleRequestReadinessMessageV1 =
  'Supply the listed evidence and approval IDs before requesting a transition.' as const;

export interface ActivationConsoleRequestReadinessInputV1 {
  readonly permitted: unknown;
  readonly requiredEvidence: unknown;
  readonly requiredApprovals: unknown;
  readonly evidenceText: unknown;
  readonly approvalText: unknown;
}

export interface ActivationConsoleRequestReadinessForbiddenV1 {
  readonly status: 'not-ready';
  readonly code: 'forbidden-target';
}

export interface ActivationConsoleRequestReadinessInvalidV1 {
  readonly status: 'not-ready';
  readonly code: 'invalid-request';
}

export interface ActivationConsoleRequestReadinessMissingV1 {
  readonly status: 'not-ready';
  readonly code: 'missing-ids';
  readonly missing: readonly ('evidence' | 'approvals')[];
  readonly message: typeof activationConsoleRequestReadinessMessageV1;
}

export interface ActivationConsoleRequestReadinessReadyV1 {
  readonly status: 'ready';
  readonly evidenceIds: readonly string[];
  readonly approvalIds: readonly string[];
}

export type ActivationConsoleRequestReadinessV1 =
  | ActivationConsoleRequestReadinessForbiddenV1
  | ActivationConsoleRequestReadinessInvalidV1
  | ActivationConsoleRequestReadinessMissingV1
  | ActivationConsoleRequestReadinessReadyV1;

function forbidden(): ActivationConsoleRequestReadinessForbiddenV1 {
  return Object.freeze({ status: 'not-ready', code: 'forbidden-target' });
}

function invalid(): ActivationConsoleRequestReadinessInvalidV1 {
  return Object.freeze({ status: 'not-ready', code: 'invalid-request' });
}

function splitIds(value: string): readonly string[] {
  return Object.freeze([
    ...new Set(
      value
        .split(/[,\n]/u)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ]);
}

function requirementCount(value: unknown): number | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
  }
  return value.length;
}

export function assessActivationConsoleRequestReadinessV1(
  input: ActivationConsoleRequestReadinessInputV1,
): ActivationConsoleRequestReadinessV1 {
  let permitted: unknown;
  try {
    permitted = input.permitted;
  } catch {
    return invalid();
  }
  if (typeof permitted !== 'boolean') return invalid();
  if (!permitted) return forbidden();

  let requiredEvidence: unknown;
  let requiredApprovals: unknown;
  let evidenceText: unknown;
  let approvalText: unknown;
  try {
    requiredEvidence = input.requiredEvidence;
    requiredApprovals = input.requiredApprovals;
    evidenceText = input.evidenceText;
    approvalText = input.approvalText;
  } catch {
    return invalid();
  }
  const evidenceRequired = requirementCount(requiredEvidence);
  const approvalsRequired = requirementCount(requiredApprovals);
  if (
    evidenceRequired === undefined ||
    approvalsRequired === undefined ||
    typeof evidenceText !== 'string' ||
    typeof approvalText !== 'string'
  ) {
    return invalid();
  }

  const evidenceIds = splitIds(evidenceText);
  const approvalIds = splitIds(approvalText);
  const missing: ('evidence' | 'approvals')[] = [];
  if (evidenceRequired > 0 && evidenceIds.length === 0) missing.push('evidence');
  if (approvalsRequired > 0 && approvalIds.length === 0) missing.push('approvals');
  if (missing.length > 0) {
    return Object.freeze({
      status: 'not-ready',
      code: 'missing-ids',
      missing: Object.freeze(missing),
      message: activationConsoleRequestReadinessMessageV1,
    });
  }
  return Object.freeze({ status: 'ready', evidenceIds, approvalIds });
}

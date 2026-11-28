/** Pure activation requirement copy. Display text is not validation, dispatch, or acceptance. */

export interface ActivationConsoleRequirementTransitionV1 {
  readonly permitted: boolean;
  readonly reasons: readonly string[];
  readonly requiredApprovals: readonly string[];
  readonly requiredEvidence: readonly string[];
}

export interface ActivationConsoleRequirementCopyInputV1 {
  readonly moduleCount: number;
  readonly transitions: readonly ActivationConsoleRequirementTransitionV1[];
}

export type ActivationConsoleRequirementListCopyV1 =
  | 'No additional reasons supplied.'
  | 'None listed.'
  | { readonly status: 'items'; readonly count: number };

export interface ActivationConsoleRequirementTransitionCopyV1 {
  readonly availability: 'Request available; the server must validate it.' | 'Request unavailable.';
  readonly reasons: ActivationConsoleRequirementListCopyV1;
  readonly approvals: ActivationConsoleRequirementListCopyV1;
  readonly evidence: ActivationConsoleRequirementListCopyV1;
}

export type ActivationConsoleRequirementCopyV1 =
  | { readonly status: 'empty'; readonly publicText: 'No modules in this snapshot.' }
  | { readonly status: 'none'; readonly publicText: 'No transitions available.' }
  | {
      readonly status: 'projected';
      readonly transitions: readonly ActivationConsoleRequirementTransitionCopyV1[];
    }
  | { readonly status: 'refused'; readonly code: 'invalid-copy' };

const AVAILABLE = 'Request available; the server must validate it.';
const UNAVAILABLE = 'Request unavailable.';
const EMPTY_REASONS = 'No additional reasons supplied.';
const NONE_LISTED = 'None listed.';

const refused = (): ActivationConsoleRequirementCopyV1 => ({
  status: 'refused',
  code: 'invalid-copy',
});

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(
  value: unknown,
  emptyLabel: 'No additional reasons supplied.' | 'None listed.',
): ActivationConsoleRequirementListCopyV1 | undefined {
  if (!Array.isArray(value)) return undefined;
  const count = value.length;
  for (let index = 0; index < count; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== 'string') return undefined;
  }
  if (count === 0) return emptyLabel;
  return { status: 'items', count };
}

export function projectActivationConsoleRequirementCopyV1(
  input: ActivationConsoleRequirementCopyInputV1,
): ActivationConsoleRequirementCopyV1 {
  try {
    if (!isPlain(input)) return refused();
    if (!Object.hasOwn(input, 'moduleCount') || typeof input.moduleCount !== 'number')
      return refused();
    const moduleCount = input.moduleCount;
    if (!Number.isFinite(moduleCount) || moduleCount < 0) return refused();
    if (!Object.hasOwn(input, 'transitions') || !Array.isArray(input.transitions)) return refused();
    const projected: ActivationConsoleRequirementTransitionCopyV1[] = [];
    for (let index = 0; index < input.transitions.length; index += 1) {
      if (!Object.hasOwn(input.transitions, index)) return refused();
      const entry: unknown = input.transitions[index];
      if (!isPlain(entry)) return refused();
      if (!Object.hasOwn(entry, 'permitted') || typeof entry['permitted'] !== 'boolean')
        return refused();
      const reasons = stringList(
        Object.hasOwn(entry, 'reasons') ? entry['reasons'] : undefined,
        EMPTY_REASONS,
      );
      const approvals = stringList(
        Object.hasOwn(entry, 'requiredApprovals') ? entry['requiredApprovals'] : undefined,
        NONE_LISTED,
      );
      const evidence = stringList(
        Object.hasOwn(entry, 'requiredEvidence') ? entry['requiredEvidence'] : undefined,
        NONE_LISTED,
      );
      if (reasons === undefined || approvals === undefined || evidence === undefined)
        return refused();
      projected.push({
        availability: entry['permitted'] ? AVAILABLE : UNAVAILABLE,
        reasons,
        approvals,
        evidence,
      });
    }
    if (moduleCount === 0) {
      return { status: 'empty', publicText: 'No modules in this snapshot.' };
    }
    if (projected.length === 0) {
      return { status: 'none', publicText: 'No transitions available.' };
    }
    return { status: 'projected', transitions: projected };
  } catch {
    return refused();
  }
}

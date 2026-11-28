/**
 * Pure projection of module labels, target-state labels, and reasons as inert text.
 * markupInterpreted false records that this function does not interpret markup.
 * It is not a renderer proof. ACSC-011 stays partial until a later renderer grant.
 */

const LABEL_MAX_CODE_POINTS = 200;
const REASON_MAX_CODE_POINTS = 500;

export interface ActivationInertLabelledV1 {
  readonly status: 'labelled';
  readonly text: string;
}

export interface ActivationInertUnlabelledV1 {
  readonly status: 'unlabelled';
}

export type ActivationInertLabelFieldV1 = ActivationInertLabelledV1 | ActivationInertUnlabelledV1;

export interface ActivationInertReasonV1 {
  readonly text: string;
  readonly inert: true;
}

export interface ActivationInertLabelAdmittedV1 {
  readonly moduleLabel: ActivationInertLabelFieldV1;
  readonly targetStateLabel: ActivationInertLabelFieldV1;
  readonly reasons: readonly ActivationInertReasonV1[];
  readonly markupInterpreted: false;
}

export interface ActivationInertLabelRefusedV1 {
  readonly status: 'refused';
  readonly code: 'reason-too-long' | 'reason-not-text';
}

export type ActivationInertLabelProjectionV1 =
  ActivationInertLabelAdmittedV1 | ActivationInertLabelRefusedV1;

function codePointLength(value: string): number {
  return [...value].length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unlabelled(): ActivationInertUnlabelledV1 {
  return Object.freeze({ status: 'unlabelled' });
}

function refused(code: ActivationInertLabelRefusedV1['code']): ActivationInertLabelRefusedV1 {
  return Object.freeze({ status: 'refused', code });
}

function labelField(
  catalog: Readonly<Record<string, unknown>> | undefined,
  key: string,
): ActivationInertLabelFieldV1 {
  try {
    if (catalog === undefined || !isRecord(catalog) || !Object.hasOwn(catalog, key)) {
      return unlabelled();
    }
    const value = catalog[key];
    if (
      typeof value !== 'string' ||
      value.trim() === '' ||
      codePointLength(value) > LABEL_MAX_CODE_POINTS
    ) {
      return unlabelled();
    }
    return Object.freeze({ status: 'labelled', text: value });
  } catch {
    return unlabelled();
  }
}

type ReasonCopyV1 =
  | { readonly ok: false; readonly refusal: ActivationInertLabelRefusedV1 }
  | { readonly ok: true; readonly reasons: readonly ActivationInertReasonV1[] };

function copyReasons(reasons: readonly unknown[]): ReasonCopyV1 {
  try {
    if (!Array.isArray(reasons)) {
      return { ok: false, refusal: refused('reason-not-text') };
    }
    const copied: ActivationInertReasonV1[] = [];
    for (const reason of reasons) {
      if (typeof reason !== 'string') {
        // Named local decision: the proposal names no code for a non-string reason.
        return { ok: false, refusal: refused('reason-not-text') };
      }
      if (codePointLength(reason) > REASON_MAX_CODE_POINTS) {
        return { ok: false, refusal: refused('reason-too-long') };
      }
      copied.push(Object.freeze({ text: reason, inert: true }));
    }
    return { ok: true, reasons: Object.freeze(copied) };
  } catch {
    return { ok: false, refusal: refused('reason-not-text') };
  }
}

export function projectActivationConsoleInertLabelV1(
  moduleId: string,
  targetState: string,
  reasons: readonly unknown[],
  moduleLabels?: Readonly<Record<string, unknown>> | undefined,
  targetStateLabels?: Readonly<Record<string, unknown>> | undefined,
): ActivationInertLabelProjectionV1 {
  const copied = copyReasons(reasons);
  if (!copied.ok) {
    return copied.refusal;
  }
  const projection: ActivationInertLabelAdmittedV1 = {
    moduleLabel: labelField(moduleLabels, moduleId),
    targetStateLabel: labelField(targetStateLabels, targetState),
    reasons: copied.reasons,
    markupInterpreted: false,
  };
  return Object.freeze(projection);
}

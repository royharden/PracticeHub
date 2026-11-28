import {
  canonicalScopeKey,
  capabilityStates,
  initialCapabilityDimensions,
  type CapabilityApproval,
  type CapabilityDimension,
  type CapabilityId,
  type CapabilityScope,
  type CapabilityState,
} from './capability.js';

export interface ActivationProofBoundV1 {
  readonly tenantId: string;
  readonly capabilityId: CapabilityId;
  readonly targetState: CapabilityState;
  readonly scope: CapabilityScope;
  readonly initiatorRef: string;
}

export interface ActivationProofRequestV1 {
  readonly evidenceIds: readonly string[];
  readonly approvalIds: readonly string[];
}

export interface ActivationProofCatalogEntryV1 {
  readonly id: string;
  readonly tenantId: string;
  readonly capabilityId: CapabilityId;
  readonly targetState: CapabilityState;
  readonly scope: CapabilityScope;
  readonly validity: 'valid' | 'revoked';
  readonly payload:
    | { readonly kind: 'approval'; readonly approval: CapabilityApproval }
    | { readonly kind: 'evidence'; readonly evidenceRef: string };
}

export type ActivationProofRefusalV1 =
  | 'invalid-bound'
  | 'invalid-request'
  | 'invalid-catalog'
  | 'selection-limit'
  | 'catalog-limit'
  | 'duplicate-request-id'
  | 'ambiguous-catalog-id'
  | 'unknown-id'
  | 'wrong-kind'
  | 'revoked-proof'
  | 'target-mismatch'
  | 'self-approval';

export type ActivationProofSelectionV1 =
  | {
      readonly status: 'selected';
      readonly approvals: readonly CapabilityApproval[];
      readonly evidenceRefs: readonly string[];
    }
  | { readonly status: 'refused'; readonly reasons: readonly ActivationProofRefusalV1[] };

export const activationProofSelectionLimitsV1 = Object.freeze({
  selectedPerList: 100,
  catalog: 1000,
});

class SelectionRefusal extends Error {
  constructor(readonly code: ActivationProofRefusalV1) {
    super(code);
  }
}

function refuse(code: ActivationProofRefusalV1): never {
  throw new SelectionRefusal(code);
}

/** Only plain, own data properties are read; accessors are never invoked. */
function record(
  value: unknown,
  keys: readonly string[],
  code: ActivationProofRefusalV1,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return refuse(code);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return refuse(code);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const names = Reflect.ownKeys(descriptors);
  if (
    names.length !== keys.length ||
    names.some((key) => typeof key !== 'string' || !keys.includes(key))
  ) {
    return refuse(code);
  }
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) return refuse(code);
    copy[key] = descriptor.value as unknown;
  }
  return copy;
}

function text(value: unknown, code: ActivationProofRefusalV1): string {
  if (typeof value !== 'string' || value.trim().length === 0) return refuse(code);
  return value; // Validation does not normalize IDs or proof references.
}

function state(value: unknown, code: ActivationProofRefusalV1): CapabilityState {
  if (typeof value !== 'string' || !(capabilityStates as readonly string[]).includes(value))
    return refuse(code);
  return value as CapabilityState;
}

function capabilityId(value: unknown, code: ActivationProofRefusalV1): CapabilityId {
  const id = text(value, code);
  // Same syntax as capability.ts; syntax alone does not establish registry membership.
  if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/.test(id)) return refuse(code);
  return id as CapabilityId;
}

function scope(value: unknown, code: ActivationProofRefusalV1): CapabilityScope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return refuse(code);
  const names = Reflect.ownKeys(value);
  if (
    names.some(
      (key) =>
        typeof key !== 'string' ||
        !(initialCapabilityDimensions as readonly string[]).includes(key),
    )
  ) {
    return refuse(code);
  }
  const data = record(value, names as string[], code);
  const copy: Partial<Record<CapabilityDimension, string>> = {};
  for (const key of names as CapabilityDimension[]) {
    if (data[key] !== undefined) copy[key] = text(data[key], code);
  }
  return copy;
}

function array(
  value: unknown,
  maximum: number,
  invalid: ActivationProofRefusalV1,
  overflow: ActivationProofRefusalV1,
): readonly unknown[] {
  if (!Array.isArray(value)) return refuse(invalid);
  if (value.length > maximum) return refuse(overflow);
  const copy: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) return refuse(invalid);
    copy.push(descriptor.value as unknown);
  }
  return copy;
}

function sameTarget(bound: ActivationProofBoundV1, entry: ActivationProofCatalogEntryV1): boolean {
  return (
    bound.tenantId === entry.tenantId &&
    bound.capabilityId === entry.capabilityId &&
    bound.targetState === entry.targetState &&
    canonicalScopeKey(bound.scope) === canonicalScopeKey(entry.scope) &&
    // Delimiter-bearing values can collide in the canonical string. Preserve exact scope equality too.
    Object.keys(bound.scope).length === Object.keys(entry.scope).length &&
    Object.entries(bound.scope).every(
      ([key, value]) => entry.scope[key as CapabilityDimension] === value,
    )
  );
}

/**
 * Pure selection, NOT authentication, authorization or transition execution.
 * A trusted server adapter must supply the bound context and authentic catalog,
 * bind fresh revocation/tenant/scope and proof provenance, resolve rollback/review
 * metadata, and invoke the governed command against fresh state atomically.
 * Role strings/IDs/evidence prefixes here confer no authority or ceiling release.
 * Unknown inputs are intentionally accepted at this boundary for fail-closed runtime checks.
 */
export function selectActivationConsoleProofsV1(
  boundInput: unknown,
  requestedInput: unknown,
  catalogInput: unknown,
): ActivationProofSelectionV1 {
  let invalid: ActivationProofRefusalV1 = 'invalid-bound';
  try {
    const b = record(
      boundInput,
      ['tenantId', 'capabilityId', 'targetState', 'scope', 'initiatorRef'],
      invalid,
    );
    const bound: ActivationProofBoundV1 = {
      tenantId: text(b['tenantId'], invalid),
      capabilityId: capabilityId(b['capabilityId'], invalid),
      targetState: state(b['targetState'], invalid),
      scope: scope(b['scope'], invalid),
      initiatorRef: text(b['initiatorRef'], invalid),
    };
    invalid = 'invalid-request';
    const request = record(requestedInput, ['evidenceIds', 'approvalIds'], invalid);
    const evidenceIds = array(request['evidenceIds'], 100, invalid, 'selection-limit');
    const approvalIds = array(request['approvalIds'], 100, invalid, 'selection-limit');
    const ids = [evidenceIds, approvalIds].map((list) => {
      const result = list.map((id) => text(id, invalid));
      if (new Set(result).size !== result.length) return refuse('duplicate-request-id');
      return result;
    });
    invalid = 'invalid-catalog';
    const entries = array(catalogInput, 1000, invalid, 'catalog-limit');
    const catalog = new Map<string, ActivationProofCatalogEntryV1>();
    for (const raw of entries) {
      const entry = record(
        raw,
        ['id', 'tenantId', 'capabilityId', 'targetState', 'scope', 'validity', 'payload'],
        invalid,
      );
      const id = text(entry['id'], invalid);
      if (catalog.has(id)) return refuse('ambiguous-catalog-id');
      const rawPayload = entry['payload'];
      // Inspect the discriminator as a data property before selecting the exact payload shape.
      if (typeof rawPayload !== 'object' || rawPayload === null) return refuse(invalid);
      const kind = Object.getOwnPropertyDescriptor(rawPayload, 'kind');
      if (kind === undefined || !Object.hasOwn(kind, 'value')) return refuse(invalid);
      let payload: ActivationProofCatalogEntryV1['payload'];
      if (kind.value === 'approval') {
        const p = record(rawPayload, ['kind', 'approval'], invalid);
        const approval = record(p['approval'], ['approverRef', 'role'], invalid);
        payload = {
          kind: 'approval',
          approval: {
            approverRef: text(approval['approverRef'], invalid),
            role: text(approval['role'], invalid),
          },
        };
      } else if (kind.value === 'evidence') {
        const p = record(rawPayload, ['kind', 'evidenceRef'], invalid);
        payload = { kind: 'evidence', evidenceRef: text(p['evidenceRef'], invalid) };
      } else return refuse(invalid);
      if (entry['validity'] !== 'valid' && entry['validity'] !== 'revoked') return refuse(invalid);
      catalog.set(id, {
        id,
        tenantId: text(entry['tenantId'], invalid),
        capabilityId: capabilityId(entry['capabilityId'], invalid),
        targetState: state(entry['targetState'], invalid),
        scope: scope(entry['scope'], invalid),
        validity: entry['validity'],
        payload,
      });
    }
    const approvals: CapabilityApproval[] = [];
    const evidenceRefs: string[] = [];
    for (const [index, list] of ids.entries()) {
      for (const id of list) {
        const entry = catalog.get(id);
        if (entry === undefined) return refuse('unknown-id');
        if (entry.payload.kind !== (index === 0 ? 'evidence' : 'approval'))
          return refuse('wrong-kind');
        if (entry.validity !== 'valid') return refuse('revoked-proof');
        if (!sameTarget(bound, entry)) return refuse('target-mismatch');
        if (entry.payload.kind === 'approval') {
          if (entry.payload.approval.approverRef === bound.initiatorRef)
            return refuse('self-approval');
          approvals.push(Object.freeze({ ...entry.payload.approval }));
        } else evidenceRefs.push(entry.payload.evidenceRef);
      }
    }
    return Object.freeze({
      status: 'selected',
      approvals: Object.freeze(approvals),
      evidenceRefs: Object.freeze(evidenceRefs),
    });
  } catch (error: unknown) {
    let code: ActivationProofRefusalV1 = invalid;
    try {
      if (error instanceof SelectionRefusal) code = error.code;
    } catch {
      // Even a hostile thrown proxy must yield a bounded refusal, not escape.
    }
    return Object.freeze({ status: 'refused', reasons: Object.freeze([code]) });
  }
}

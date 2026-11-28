import { describe, expect, it } from 'vitest';
import {
  selectActivationConsoleProofsV1 as select,
  type ActivationProofBoundV1,
  type ActivationProofCatalogEntryV1,
} from './activation-console-proof-selection.js';

const bound: ActivationProofBoundV1 = {
  tenantId: 'synthetic-tenant-a',
  capabilityId: 'synthetic.console',
  targetState: 'pilot',
  scope: { location: 'synthetic-location', cohort: 'synthetic-cohort' },
  initiatorRef: 'synthetic-initiator',
};
const request = { evidenceIds: ['evidence-1'], approvalIds: ['approval-1'] };
const empty = { evidenceIds: [], approvalIds: [] };
function evidence(id = 'evidence-1'): ActivationProofCatalogEntryV1 {
  return {
    id,
    tenantId: bound.tenantId,
    capabilityId: bound.capabilityId,
    targetState: bound.targetState,
    scope: { cohort: 'synthetic-cohort', location: 'synthetic-location' },
    validity: 'valid',
    payload: { kind: 'evidence', evidenceRef: `synthetic-ref:${id}` },
  };
}
function approval(id = 'approval-1'): ActivationProofCatalogEntryV1 {
  return {
    ...evidence(id),
    payload: {
      kind: 'approval',
      approval: { approverRef: 'synthetic-independent', role: 'synthetic-role' },
    },
  };
}
function refused(value: ReturnType<typeof select>, reason: string): void {
  expect(value).toEqual({ status: 'refused', reasons: [reason] });
  expect(Object.keys(value)).toEqual(['status', 'reasons']); // No partial proofs or raw catalog data.
}

describe('trusted-catalog proof selection (not record authentication)', () => {
  it('selects exact target records in requested order, independent of catalog order', () => {
    const result = select(
      bound,
      { evidenceIds: ['evidence-2', 'evidence-1'], approvalIds: ['approval-2', 'approval-1'] },
      [approval(), evidence(), approval('approval-2'), evidence('evidence-2')],
    );
    expect(result).toEqual({
      status: 'selected',
      evidenceRefs: ['synthetic-ref:evidence-2', 'synthetic-ref:evidence-1'],
      approvals: [
        { approverRef: 'synthetic-independent', role: 'synthetic-role' },
        { approverRef: 'synthetic-independent', role: 'synthetic-role' },
      ],
    });
  });

  it('returns empty arrays without deciding whether the governed command needs proofs', () => {
    expect(select(bound, empty, [])).toEqual({
      status: 'selected',
      approvals: [],
      evidenceRefs: [],
    });
  });

  it('refuses an unknown ID atomically after an earlier valid selection', () => {
    refused(
      select(bound, { evidenceIds: ['evidence-1', 'unknown-private-id'], approvalIds: [] }, [
        evidence(),
      ]),
      'unknown-id',
    );
  });

  it('does not trim or normalize IDs into a different trusted record', () => {
    refused(
      select(bound, { evidenceIds: [' evidence-1 '], approvalIds: [] }, [evidence()]),
      'unknown-id',
    );
    const exact = evidence(' evidence-1 ');
    expect(select(bound, { evidenceIds: [' evidence-1 '], approvalIds: [] }, [exact]).status).toBe(
      'selected',
    );
  });

  it.each(['evidenceIds', 'approvalIds'] as const)('rejects duplicate requested %s', (kind) => {
    refused(select(bound, { ...empty, [kind]: ['same', 'same'] }, []), 'duplicate-request-id');
  });

  it('rejects ambiguous catalog IDs even if the duplicate is not requested', () => {
    refused(select(bound, empty, [evidence(), approval('evidence-1')]), 'ambiguous-catalog-id');
  });

  it('does not interpret an approval as evidence or evidence as approval', () => {
    refused(select(bound, request, [approval('evidence-1'), approval()]), 'wrong-kind');
    refused(select(bound, request, [evidence(), evidence('approval-1')]), 'wrong-kind');
  });

  it('refuses a selected revoked proof but may ignore a well-formed unselected revoked record', () => {
    refused(
      select(bound, request, [evidence(), { ...approval(), validity: 'revoked' }]),
      'revoked-proof',
    );
    expect(select(bound, empty, [{ ...approval(), validity: 'revoked' }]).status).toBe('selected');
  });

  it.each([
    { tenantId: 'synthetic-tenant-b' },
    { capabilityId: 'synthetic.other' },
    { targetState: 'active' },
    { scope: {} },
    { scope: { location: 'other-location', cohort: 'synthetic-cohort' } },
    { scope: { location: 'synthetic-location', cohort: 'synthetic-cohort', payer: 'extra' } },
  ])('rejects exact-target mismatch %j', (difference) => {
    refused(
      select(bound, request, [evidence(), { ...approval(), ...difference }]),
      'target-mismatch',
    );
  });

  it('does not let delimiter collisions in canonicalScopeKey alias another scope', () => {
    const b = { ...bound, scope: { location: 'a/payer=b' } };
    refused(
      select(b, { evidenceIds: ['evidence-1'], approvalIds: [] }, [
        { ...evidence(), scope: { location: 'a', payer: 'b' } },
      ]),
      'target-mismatch',
    );
  });

  it('rejects selected self-approval while not treating role labels as authority', () => {
    const self = {
      ...approval(),
      payload: { kind: 'approval', approval: { approverRef: bound.initiatorRef, role: 'Sponsor' } },
    };
    refused(select(bound, request, [evidence(), self]), 'self-approval');
    expect(select(bound, request, [evidence(), approval()]).status).toBe('selected');
    // Acceptance here means selection from supplied data, not authentication or policy satisfaction.
  });

  it.each([
    null,
    undefined,
    [],
    1,
    { ...bound, tenantId: '' },
    { ...bound, initiatorRef: ' ' },
    { ...bound, targetState: 'invented' },
    { ...bound, capabilityId: 'malformed' },
    { ...bound, scope: { invented: 'scope' } },
    { ...bound, scope: { location: 1 } },
  ])('refuses malformed bound input %#', (value) => {
    refused(select(value, empty, []), 'invalid-bound');
  });

  it.each([
    null,
    [],
    {},
    { evidenceIds: [], approvalIds: [], tenantId: 'client-override' },
    { evidenceIds: [null], approvalIds: [] },
    { evidenceIds: [' '], approvalIds: [] },
    { evidenceIds: [], approvalIds: [1] },
  ])('refuses malformed request or client override %#', (value) => {
    refused(select(bound, value, []), 'invalid-request');
  });

  it.each([
    null,
    {},
    [null],
    [{ ...evidence(), validity: 'invented' }],
    [{ ...evidence(), id: '' }],
    [{ ...evidence(), capabilityId: 'malformed' }],
    [{ ...evidence(), payload: { kind: 'evidence', evidenceRef: ' ' } }],
    [{ ...approval(), payload: { kind: 'approval', approval: { approverRef: '', role: 'role' } } }],
    [
      {
        ...approval(),
        payload: { kind: 'approval', approval: { approverRef: 'actor', role: '' } },
      },
    ],
    [
      {
        ...approval(),
        payload: {
          kind: 'approval',
          approval: { approverRef: 'actor', role: 'role', authorized: true },
        },
      },
    ],
    [{ ...evidence(), payload: { kind: 'invented' } }],
    [{ ...evidence(), scope: null }],
  ])('refuses malformed catalog/payload %#', (value) => {
    refused(select(bound, empty, value), 'invalid-catalog');
  });

  it('rejects accessors and sparse arrays without invoking getters', () => {
    let reads = 0;
    const getter = (): never => {
      reads += 1;
      throw new Error('private-secret');
    };
    refused(
      select(
        {
          ...bound,
          get tenantId() {
            return getter();
          },
        },
        empty,
        [],
      ),
      'invalid-bound',
    );
    refused(
      select(
        bound,
        {
          get evidenceIds() {
            return getter();
          },
          approvalIds: [],
        },
        [],
      ),
      'invalid-request',
    );
    const catalog = [evidence()];
    Object.defineProperty(catalog, '0', { get: getter });
    refused(select(bound, empty, catalog), 'invalid-catalog');
    refused(select(bound, { evidenceIds: new Array(1), approvalIds: [] }, []), 'invalid-request');
    expect(reads).toBe(0);
  });

  it('bounds work at 100 IDs per list and 1000 catalog records, checking overflow before elements', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => evidence(`id-${i}`));
    expect(
      select(bound, { evidenceIds: rows.slice(0, 100).map((row) => row.id), approvalIds: [] }, rows)
        .status,
    ).toBe('selected');
    const excessive = new Array(101);
    Object.defineProperty(excessive, '0', {
      get: () => {
        throw new Error('must not inspect oversized list');
      },
    });
    refused(select(bound, { evidenceIds: excessive, approvalIds: [] }, []), 'selection-limit');
    refused(select(bound, { evidenceIds: [], approvalIds: excessive }, []), 'selection-limit');
    const huge = new Array(1001);
    Object.defineProperty(huge, '0', {
      get: () => {
        throw new Error('must not inspect oversized catalog');
      },
    });
    refused(select(bound, empty, huge), 'catalog-limit');
  });

  it('contains hostile reflection failures without leaking the thrown object', () => {
    const thrown = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('private exception');
        },
      },
    );
    const unsafe = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw thrown;
        },
      },
    );
    refused(select(unsafe, empty, []), 'invalid-bound');
  });

  it('copies and freezes outputs without mutating frozen caller data', () => {
    const row = approval();
    if (row.payload.kind !== 'approval') throw new Error('fixture');
    Object.freeze(row.payload.approval);
    Object.freeze(row.payload);
    Object.freeze(row.scope);
    Object.freeze(row);
    const rows = Object.freeze([Object.freeze(evidence()), row]);
    const result = select(Object.freeze(bound), Object.freeze(request), rows);
    expect(result.status).toBe('selected');
    if (result.status !== 'selected') throw new Error('expected selection');
    expect(result.approvals[0]).not.toBe(row.payload.approval);
    expect(Object.isFrozen(result.approvals)).toBe(true);
    expect(Object.isFrozen(result.evidenceRefs)).toBe(true);
    const selected = result.approvals[0];
    if (selected === undefined) throw new Error('missing fixture approval');
    expect(Reflect.set(selected, 'role', 'forged-role')).toBe(false);
    expect(row.payload.approval.role).toBe('synthetic-role');
    expect(request).toEqual({ evidenceIds: ['evidence-1'], approvalIds: ['approval-1'] });
    expect(bound.scope).toEqual({ location: 'synthetic-location', cohort: 'synthetic-cohort' });
  });
});

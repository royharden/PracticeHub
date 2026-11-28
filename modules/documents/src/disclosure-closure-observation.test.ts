import { describe, expect, it, vi } from 'vitest';

import { observeDisclosureClosure } from './disclosure-closure-observation.js';
import * as records from './records.js';

const blob = 'blob://documents/0000000000000000000000000000000000000000000000000000000000000000';

function disclosure(
  overrides: {
    readonly disclosureId?: unknown;
    readonly tenantId?: unknown;
    readonly subjectPersonRef?: unknown;
    readonly recipientRef?: unknown;
    readonly purpose?: unknown;
    readonly requestedBy?: unknown;
    readonly includedArtifactRefs?: unknown;
    readonly excludedOutOfScopeRefs?: unknown;
    readonly excludedGeneticRefs?: unknown;
    readonly disclosedAt?: unknown;
    readonly closureStatus?: unknown;
    readonly closureEvidenceRef?: unknown;
    readonly synthetic?: unknown;
  } = {},
) {
  return {
    disclosureId: 'synthetic-disclosure',
    tenantId: 'synthetic-tenant',
    subjectPersonRef: 'synthetic-subject',
    recipientRef: 'synthetic-recipient',
    purpose: 'patient-request',
    requestedBy: 'synthetic-actor',
    includedArtifactRefs: [blob],
    excludedOutOfScopeRefs: [],
    excludedGeneticRefs: [],
    disclosedAt: '2026-01-01T00:00:00Z',
    closureStatus: 'transmitted',
    synthetic: true,
    ...overrides,
  };
}

describe('disclosure closure observation', () => {
  it('observes a transmitted disclosure closed with synthetic-closure', () => {
    const input = disclosure();
    const before = structuredClone(input);
    const spy = vi.spyOn(records, 'closeDisclosure');
    const compile = vi.spyOn(records, 'compileRecordsDisclosure');
    const audit = vi.spyOn(records, 'disclosureAuditInput');
    const plan = vi.spyOn(records, 'planDocumentDestruction');
    const execute = vi.spyOn(records, 'executeDocumentDestruction');
    try {
      const result = observeDisclosureClosure(input, 'synthetic-closure');
      expect(result).toEqual({
        status: 'observed',
        disclosureId: 'synthetic-disclosure',
        closureStatus: 'closed-with-evidence',
        closureEvidenceRef: 'synthetic-closure',
      });
      expect(Object.keys(result)).toEqual([
        'status',
        'disclosureId',
        'closureStatus',
        'closureEvidenceRef',
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(compile).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect(plan).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(input.closureStatus).toBe('transmitted');
      expect(input).not.toHaveProperty('closureEvidenceRef');
      expect(input).toEqual(before);
    } finally {
      spy.mockRestore();
      compile.mockRestore();
      audit.mockRestore();
      plan.mockRestore();
      execute.mockRestore();
    }
  });

  it('returns the evidence ref the caller passed and leaves the input transmitted', () => {
    const input = disclosure();
    const before = structuredClone(input);
    const spy = vi.spyOn(records, 'closeDisclosure');
    try {
      expect(observeDisclosureClosure(input, 'synthetic-evidence')).toEqual({
        status: 'observed',
        disclosureId: 'synthetic-disclosure',
        closureStatus: 'closed-with-evidence',
        closureEvidenceRef: 'synthetic-evidence',
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(input.closureStatus).toBe('transmitted');
      expect(input).not.toHaveProperty('closureEvidenceRef');
      expect(input).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    {
      name: 'already closed',
      input: () =>
        disclosure({
          closureStatus: 'closed-with-evidence',
          closureEvidenceRef: 'synthetic-closure',
        }),
      evidence: 'synthetic-closure',
    },
    {
      name: 'evidence ref with a space',
      input: () => disclosure(),
      evidence: 'synthetic closure',
    },
  ])('refuses $name from DocumentError with no exception text', ({ input, evidence }) => {
    const value = input();
    const before = structuredClone(value);
    const spy = vi.spyOn(records, 'closeDisclosure');
    try {
      const result = observeDisclosureClosure(value, evidence);
      const body = JSON.stringify(result);
      expect(result).toEqual({ status: 'refused', code: 'invalid-closure' });
      expect(Object.keys(result)).toEqual(['status', 'code']);
      expect(body).not.toContain('DocumentError');
      expect(body).not.toContain('already closed');
      expect(body).not.toContain('reference');
      expect(body).not.toContain('prose');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(value).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    { name: 'synthetic false', input: () => disclosure({ synthetic: false }) },
    { name: 'tenant Synthetic', input: () => disclosure({ tenantId: 'Synthetic' }) },
    { name: 'disclosureId Synthetic', input: () => disclosure({ disclosureId: 'Synthetic' }) },
    { name: 'purpose marketing', input: () => disclosure({ purpose: 'marketing' }) },
    {
      name: 'subject with a space',
      input: () => disclosure({ subjectPersonRef: 'synthetic subject' }),
    },
    { name: 'recipient Recipient', input: () => disclosure({ recipientRef: 'Recipient' }) },
    { name: 'requester Actor', input: () => disclosure({ requestedBy: 'Actor' }) },
    {
      name: 'offset disclosedAt',
      input: () => disclosure({ disclosedAt: '2026-01-01T00:00:00-04:00' }),
    },
    { name: 'disclosedAt not-a-date', input: () => disclosure({ disclosedAt: 'not-a-date' }) },
    {
      name: 'included ref outside the blob grammar',
      input: () => disclosure({ includedArtifactRefs: ['blob://documents/not-a-hash'] }),
    },
    { name: 'closure status draft', input: () => disclosure({ closureStatus: 'draft' }) },
  ])('refuses $name before the helper call', ({ input }) => {
    const value = input();
    const before = structuredClone(value);
    const spy = vi.spyOn(records, 'closeDisclosure');
    try {
      const result = observeDisclosureClosure(value, 'synthetic-closure');
      expect(result).toEqual({ status: 'refused', code: 'invalid-closure' });
      expect(Object.keys(result)).toEqual(['status', 'code']);
      expect(spy).not.toHaveBeenCalled();
      expect(value).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('disclosure closure calendar and artifact-list regressions', () => {
  // PKG97-0976-F1: parseable calendar rollover must not reach closeDisclosure.
  it.each([
    '2026-02-31T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2024-02-30T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2100-02-29T00:00:00Z',
  ])('refuses nonexistent Gregorian date %s before the helper call', (disclosedAt) => {
    const input = disclosure({ disclosedAt });
    const before = structuredClone(input);
    const spy = vi.spyOn(records, 'closeDisclosure');
    try {
      expect(observeDisclosureClosure(input, 'synthetic-closure')).toEqual({
        status: 'refused',
        code: 'invalid-closure',
      });
      expect(spy).not.toHaveBeenCalled();
      expect(input).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    '2024-02-29T23:59:59Z',
    '2000-02-29T12:34:56.1Z',
    '0000-02-29T12:34:56.12Z',
    '2028-02-29T12:34:56.123Z',
    '1900-02-28T00:00:00Z',
    '9999-12-31T23:59:59.999Z',
    '2026-04-30T00:00:00Z',
  ])('preserves valid four-digit UTC instant %s', (disclosedAt) => {
    const input = disclosure({ disclosedAt });
    const before = structuredClone(input);
    const spy = vi.spyOn(records, 'closeDisclosure');
    try {
      expect(observeDisclosureClosure(input, 'synthetic-closure')).toEqual({
        status: 'observed',
        disclosureId: 'synthetic-disclosure',
        closureStatus: 'closed-with-evidence',
        closureEvidenceRef: 'synthetic-closure',
      });
      expect(spy).toHaveBeenCalledExactlyOnceWith(input, 'synthetic-closure');
      expect(input).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['10000-01-01T00:00:00Z', '+002026-01-01T00:00:00Z', '2026-01-01T00:00:00.1234Z'])(
    'keeps the declared UTC shape restriction for %s',
    (disclosedAt) => {
      const spy = vi.spyOn(records, 'closeDisclosure');
      try {
        expect(observeDisclosureClosure(disclosure({ disclosedAt }), 'synthetic-closure')).toEqual({
          status: 'refused',
          code: 'invalid-closure',
        });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );

  // PKG97-0976-F2: every numeric position must own a grammar-valid string ref.
  it.each([
    { name: 'one hole', refs: () => new Array<string>(1) },
    { name: 'leading hole', refs: () => Object.assign(new Array<string>(2), { 1: blob }) },
    { name: 'trailing hole', refs: () => Object.assign(new Array<string>(2), { 0: blob }) },
    {
      name: 'inherited indexed blob ref',
      refs: () => {
        const refs = new Array<string>(1);
        Object.setPrototypeOf(refs, [blob]);
        return refs;
      },
    },
    { name: 'own undefined element', refs: () => [blob, undefined] },
    { name: 'own non-string element', refs: () => [blob, false] },
    { name: 'own malformed blob ref', refs: () => [blob, 'blob://documents/not-a-hash'] },
  ])('refuses $name before the helper call', ({ refs }) => {
    const input = disclosure({ includedArtifactRefs: refs() });
    const spy = vi.spyOn(records, 'closeDisclosure');
    try {
      expect(observeDisclosureClosure(input, 'synthetic-closure')).toEqual({
        status: 'refused',
        code: 'invalid-closure',
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    { name: 'empty included-artifact list', refs: [] },
    { name: 'dense included-artifact list', refs: [blob, blob.replace(/0/g, 'a')] },
  ])('preserves $name', ({ refs }) => {
    const input = disclosure({ includedArtifactRefs: refs });
    const before = structuredClone(input);
    const spy = vi.spyOn(records, 'closeDisclosure');
    try {
      expect(observeDisclosureClosure(input, 'synthetic-closure')).toEqual({
        status: 'observed',
        disclosureId: 'synthetic-disclosure',
        closureStatus: 'closed-with-evidence',
        closureEvidenceRef: 'synthetic-closure',
      });
      expect(spy).toHaveBeenCalledExactlyOnceWith(input, 'synthetic-closure');
      expect(input).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';

import { observeDisclosureAudit } from './disclosure-audit-observation.js';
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
    readonly geneticIncludedUnder?: unknown;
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

const observedBase = {
  status: 'observed',
  stream: 'disclosure',
  action: 'records-disclosed',
  decision: 'allow',
  purpose: 'patient-request',
  actorRef: 'synthetic-actor',
  recipientRef: 'synthetic-recipient',
  occurredAt: '2026-01-01T00:00:00Z',
  disclosureId: 'synthetic-disclosure',
  subjectRef: 'synthetic-subject',
  includedCount: '1',
  geneticIncluded: false,
};

describe('disclosure audit observation', () => {
  it('observes the audit input for one included ref', () => {
    const input = disclosure();
    const before = structuredClone(input);
    const spy = vi.spyOn(records, 'disclosureAuditInput');
    const compile = vi.spyOn(records, 'compileRecordsDisclosure');
    const close = vi.spyOn(records, 'closeDisclosure');
    const search = vi.spyOn(records, 'scopedSearch');
    const version = vi.spyOn(records, 'currentVersion');
    try {
      const result = observeDisclosureAudit(input);
      expect(result).toEqual(observedBase);
      expect(Object.keys(result)).toEqual([
        'status',
        'stream',
        'action',
        'decision',
        'purpose',
        'actorRef',
        'recipientRef',
        'occurredAt',
        'disclosureId',
        'subjectRef',
        'includedCount',
        'geneticIncluded',
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(compile).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
      expect(version).not.toHaveBeenCalled();
      expect(input).toEqual(before);
      expect(input.closureStatus).toBe('transmitted');
    } finally {
      spy.mockRestore();
      compile.mockRestore();
      close.mockRestore();
      search.mockRestore();
      version.mockRestore();
    }
  });

  it('keeps allow for treatment, an empty list, and a closed disclosure, and flags genetic inclusion', () => {
    const treatment = disclosure({ purpose: 'treatment' });
    const empty = disclosure({ includedArtifactRefs: [] });
    const closed = disclosure({
      closureStatus: 'closed-with-evidence',
      closureEvidenceRef: 'synthetic-closure',
    });
    const genetic = disclosure({
      geneticIncludedUnder: {
        authorizationRef: 'auth:synthetic',
        writtenEvidenceRef: 'evidence:synthetic',
      },
    });
    const beforeClosed = structuredClone(closed);
    const spy = vi.spyOn(records, 'disclosureAuditInput');
    try {
      expect(observeDisclosureAudit(treatment)).toEqual({
        ...observedBase,
        purpose: 'treatment',
      });
      expect(observeDisclosureAudit(empty)).toEqual({
        ...observedBase,
        includedCount: '0',
      });
      const closedResult = observeDisclosureAudit(closed);
      expect(closedResult).toEqual(observedBase);
      expect(JSON.stringify(closedResult)).not.toContain('synthetic-closure');
      expect(JSON.stringify(closedResult)).not.toContain('closed-with-evidence');
      expect(closed.closureStatus).toBe('closed-with-evidence');
      expect(closed).toEqual(beforeClosed);
      const geneticResult = observeDisclosureAudit(genetic);
      expect(geneticResult).toEqual({
        ...observedBase,
        geneticIncluded: true,
        partitionTags: ['gipa-genetic'],
      });
      if (geneticResult.status !== 'observed') throw new Error('expected an observed audit');
      expect(Object.keys(geneticResult)).toEqual([
        'status',
        'stream',
        'action',
        'decision',
        'purpose',
        'actorRef',
        'recipientRef',
        'occurredAt',
        'disclosureId',
        'subjectRef',
        'includedCount',
        'geneticIncluded',
        'partitionTags',
      ]);
      expect(spy).toHaveBeenCalledTimes(4);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    { name: 'purpose marketing', input: () => disclosure({ purpose: 'marketing' }) },
    { name: 'tenant Synthetic', input: () => disclosure({ tenantId: 'Synthetic' }) },
    { name: 'disclosureId Synthetic', input: () => disclosure({ disclosureId: 'Synthetic' }) },
    {
      name: 'subject with a space',
      input: () => disclosure({ subjectPersonRef: 'synthetic subject' }),
    },
    { name: 'recipient Recipient', input: () => disclosure({ recipientRef: 'Recipient' }) },
    { name: 'actor Actor', input: () => disclosure({ requestedBy: 'Actor' }) },
    {
      name: 'genetic authorization with a space',
      input: () =>
        disclosure({
          geneticIncludedUnder: {
            authorizationRef: 'auth synthetic',
            writtenEvidenceRef: 'evidence:synthetic',
          },
        }),
    },
    {
      name: 'genetic evidence with a space',
      input: () =>
        disclosure({
          geneticIncludedUnder: {
            authorizationRef: 'auth:synthetic',
            writtenEvidenceRef: 'evidence synthetic',
          },
        }),
    },
    {
      name: 'offset timestamp',
      input: () => disclosure({ disclosedAt: '2026-01-01T00:00:00-04:00' }),
    },
    { name: 'disclosedAt not-a-date', input: () => disclosure({ disclosedAt: 'not-a-date' }) },
    { name: 'synthetic false', input: () => disclosure({ synthetic: false }) },
    {
      name: 'included ref outside the blob grammar',
      input: () => disclosure({ includedArtifactRefs: ['blob://documents/not-a-hash'] }),
    },
    {
      name: 'excluded scope ref outside the blob grammar',
      input: () => disclosure({ excludedOutOfScopeRefs: ['not-a-blob'] }),
    },
    {
      name: 'excluded genetic ref outside the blob grammar',
      input: () => disclosure({ excludedGeneticRefs: [`blob://DOCUMENTS/${'0'.repeat(64)}`] }),
    },
  ])('refuses $name before the helper call', ({ input }) => {
    const value = input();
    const before = structuredClone(value);
    const spy = vi.spyOn(records, 'disclosureAuditInput');
    try {
      const result = observeDisclosureAudit(value);
      expect(result).toEqual({ status: 'refused', code: 'invalid-disclosure-audit' });
      expect(Object.keys(result)).toEqual(['status', 'code']);
      expect(JSON.stringify(result)).not.toContain('DocumentError');
      expect(JSON.stringify(result)).not.toContain('RecordsExportError');
      expect(spy).not.toHaveBeenCalled();
      expect(value).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
});

import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeScopedSearch } from './scoped-search-observation.js';
import * as records from './records.js';

function clearance(
  overrides: Partial<Parameters<typeof observeScopedSearch>[2]> = {},
): Parameters<typeof observeScopedSearch>[2] {
  return {
    tenantId: 'synthetic-tenant',
    partitionClearances: ['part2'],
    segmentClearances: ['clinical'],
    ...overrides,
  };
}

function entry(
  documentId: string,
  docType: string,
  searchTerms: string,
  overrides: Partial<Parameters<typeof observeScopedSearch>[0][number]> = {},
): Parameters<typeof observeScopedSearch>[0][number] {
  return {
    tenantId: 'synthetic-tenant',
    documentId,
    versionNo: 1,
    docType,
    searchTerms,
    partitionTags: ['part2'],
    segments: ['clinical'],
    ...overrides,
  };
}

function index(): Parameters<typeof observeScopedSearch>[0] {
  return [
    entry('synthetic-document', 'referral', 'referral fax'),
    entry('synthetic-other', 'outside-records', 'lab result'),
  ];
}

describe('observeScopedSearch', () => {
  it('calls the real search and does not name the other records helpers', () => {
    const source = readFileSync(new URL('./scoped-search-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('scopedSearch');
    expect(source).not.toContain('assertSearchIndexEntryWellFormed');
    expect(source).not.toContain('currentVersion');
    expect(source).not.toContain('versionLineage');
    expect(source).not.toContain('appendDocumentVersion');
    expect(source).not.toContain('.filter');
    expect(source).not.toContain('toLowerCase');
    expect(source).not.toContain('.trim');
    expect(source).not.toContain('haystack');
  });

  it('observes fax in any case and both rows for the shared letter', () => {
    const rows = index();
    const scope = clearance();
    const before = structuredClone({ rows, scope });
    const search = vi.spyOn(records, 'scopedSearch');
    try {
      const lower = observeScopedSearch(rows, 'fax', scope);
      const upper = observeScopedSearch(rows, 'FAX', scope);
      const padded = observeScopedSearch(rows, '  fax  ', scope);
      const shared = observeScopedSearch(rows, 'a', scope);
      expect(lower).toEqual({ status: 'observed', documentIds: ['synthetic-document'] });
      expect(upper).toEqual({ status: 'observed', documentIds: ['synthetic-document'] });
      expect(padded).toEqual({ status: 'observed', documentIds: ['synthetic-document'] });
      expect(shared).toEqual({
        status: 'observed',
        documentIds: ['synthetic-document', 'synthetic-other'],
      });
      if (lower.status !== 'observed') throw new Error('expected observed ids');
      expect(Object.isFrozen(lower)).toBe(true);
      expect(Object.keys(lower).sort()).toEqual(['documentIds', 'status']);
      expect(JSON.stringify(lower)).not.toContain('referral fax');
      expect(JSON.stringify(shared)).not.toContain('lab result');
      expect(JSON.stringify(lower)).not.toContain('searchTerms');
      expect(search).toHaveBeenCalledTimes(4);
      expect(search).toHaveBeenNthCalledWith(1, rows, 'fax', scope);
      expect(search).toHaveBeenNthCalledWith(3, rows, '  fax  ', scope);
      expect({ rows, scope }).toEqual(before);
    } finally {
      search.mockRestore();
    }
  });

  it('hides rows the clearance does not cover and still returns version zero', () => {
    const rows = index();
    const foreign = entry('synthetic-foreign', 'referral', 'referral fax', {
      tenantId: 'other-tenant',
    });
    const withForeign = [...rows, foreign];
    const openRow = entry('synthetic-document', 'referral', 'referral fax', {
      partitionTags: [],
      segments: [],
    });
    const zero = entry('synthetic-zero', 'referral', 'referral fax', { versionNo: 0 });
    const before = structuredClone({ rows, withForeign, openRow, zero });
    const hiddenTenant = observeScopedSearch(withForeign, 'fax', clearance());
    const droppedTag = observeScopedSearch(rows, 'fax', clearance({ partitionClearances: [] }));
    const droppedSegment = observeScopedSearch(rows, 'fax', clearance({ segmentClearances: [] }));
    const emptyQuery = observeScopedSearch(rows, '', clearance());
    const blankQuery = observeScopedSearch(rows, '   ', clearance());
    const open = observeScopedSearch(
      [openRow],
      'fax',
      clearance({ partitionClearances: [], segmentClearances: [] }),
    );
    const versionZero = observeScopedSearch([zero], 'fax', clearance());
    expect(hiddenTenant).toEqual({ status: 'observed', documentIds: ['synthetic-document'] });
    expect(droppedTag).toEqual({ status: 'observed', documentIds: [] });
    expect(droppedSegment).toEqual({ status: 'observed', documentIds: [] });
    expect(emptyQuery).toEqual({ status: 'observed', documentIds: [] });
    expect(blankQuery).toEqual({ status: 'observed', documentIds: [] });
    expect(open).toEqual({ status: 'observed', documentIds: ['synthetic-document'] });
    expect(versionZero).toEqual({ status: 'observed', documentIds: ['synthetic-zero'] });
    expect(zero.versionNo).toBe(0);
    expect({ rows, withForeign, openRow, zero }).toEqual(before);
  });

  it('returns no ids for an unmatched term and does not echo the descriptors', () => {
    const rows = index();
    const scope = clearance();
    const before = structuredClone({ rows, scope });
    const search = vi.spyOn(records, 'scopedSearch');
    try {
      const result = observeScopedSearch(rows, 'patient@example', scope);
      expect(result).toEqual({ status: 'observed', documentIds: [] });
      const encoded = JSON.stringify(result);
      expect(encoded).not.toContain('patient@example');
      expect(encoded).not.toContain('referral fax');
      expect(encoded).not.toContain('lab result');
      expect(encoded).not.toContain('searchTerms');
      expect(search).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledWith(rows, 'patient@example', scope);
      expect({ rows, scope }).toEqual(before);
    } finally {
      search.mockRestore();
    }
  });

  it('refuses an unknown segment or partition tag before the search', () => {
    const scope = clearance();
    const cases: ReadonlyArray<{
      readonly rows: Parameters<typeof observeScopedSearch>[0];
      readonly scope: Parameters<typeof observeScopedSearch>[2];
      readonly leak: string;
    }> = [
      {
        rows: [entry('synthetic-document', 'referral', 'referral fax', { segments: ['imaging'] })],
        scope,
        leak: 'imaging',
      },
      {
        rows: [entry('synthetic-document', 'referral', 'referral fax', { partitionTags: ['phi'] })],
        scope,
        leak: 'phi',
      },
      { rows: index(), scope: clearance({ segmentClearances: ['imaging'] }), leak: 'imaging' },
      { rows: index(), scope: clearance({ partitionClearances: ['phi'] }), leak: 'phi' },
    ];
    const search = vi.spyOn(records, 'scopedSearch');
    const checker = vi.spyOn(records, 'assertSearchIndexEntryWellFormed');
    const current = vi.spyOn(records, 'currentVersion');
    const lineage = vi.spyOn(records, 'versionLineage');
    const append = vi.spyOn(records, 'appendDocumentVersion');
    try {
      for (const request of cases) {
        expect(() =>
          records.scopedSearch(
            request.rows as readonly records.SearchIndexEntry[],
            'fax',
            request.scope as records.SearchClearance,
          ),
        ).not.toThrow();
        search.mockClear();
        const before = structuredClone(request);
        const result = observeScopedSearch(request.rows, 'fax', request.scope);
        expect(result).toEqual({ status: 'refused', code: 'invalid-search' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(result).not.toHaveProperty('documentIds');
        expect(JSON.stringify(result)).not.toContain(request.leak);
        expect(JSON.stringify(result)).not.toContain('referral fax');
        expect(search).not.toHaveBeenCalled();
        expect(request).toEqual(before);
      }
      expect(checker).not.toHaveBeenCalled();
      expect(current).not.toHaveBeenCalled();
      expect(lineage).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    } finally {
      search.mockRestore();
      checker.mockRestore();
      current.mockRestore();
      lineage.mockRestore();
      append.mockRestore();
    }
  });
});

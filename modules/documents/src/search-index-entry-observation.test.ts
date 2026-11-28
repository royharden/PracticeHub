import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { DocumentError } from './document.js';
import { observeSearchIndexEntry } from './search-index-entry-observation.js';
import * as records from './records.js';

function row(
  overrides: Partial<Parameters<typeof observeSearchIndexEntry>[0]> = {},
): Parameters<typeof observeSearchIndexEntry>[0] {
  return {
    tenantId: 'synthetic-tenant',
    documentId: 'synthetic-document',
    versionNo: 1,
    docType: 'referral',
    searchTerms: 'referral fax',
    partitionTags: [],
    segments: ['clinical'],
    ...overrides,
  };
}

describe('observeSearchIndexEntry', () => {
  it('calls the real checker and does not name the other records helpers', () => {
    const source = readFileSync(
      new URL('./search-index-entry-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('assertSearchIndexEntryWellFormed');
    expect(source).not.toContain('scopedSearch');
    expect(source).not.toContain('currentVersion');
    expect(source).not.toContain('versionLineage');
    expect(source).not.toContain('appendDocumentVersion');
    expect(source).not.toContain('nonPhiTermPattern');
    expect(source).not.toContain('/^[a-z0-9]');
  });

  it('observes the referral row and does not echo the descriptor text', () => {
    const entry = row();
    const before = structuredClone(entry);
    const checker = vi.spyOn(records, 'assertSearchIndexEntryWellFormed');
    const search = vi.spyOn(records, 'scopedSearch');
    try {
      const result = observeSearchIndexEntry(entry);
      expect(result).toEqual({ status: 'observed', wellFormed: true });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.keys(result).sort()).toEqual(['status', 'wellFormed']);
      expect(JSON.stringify(result)).not.toContain('referral fax');
      expect(JSON.stringify(result)).not.toContain('searchTerms');
      expect(checker).toHaveBeenCalledTimes(1);
      expect(checker).toHaveBeenCalledWith(entry);
      expect(search).not.toHaveBeenCalled();
      expect(entry).toEqual(before);
    } finally {
      checker.mockRestore();
      search.mockRestore();
    }
  });

  it('observes a second version, a part2 tag, and empty label lists', () => {
    const labeled = row({
      versionNo: 2,
      docType: 'outside-records',
      partitionTags: ['part2'],
      segments: ['clinical', 'billing'],
    });
    const empty = row({ partitionTags: [], segments: [] });
    const before = structuredClone({ labeled, empty });
    const checker = vi.spyOn(records, 'assertSearchIndexEntryWellFormed');
    try {
      const labeledResult = observeSearchIndexEntry(labeled);
      const emptyResult = observeSearchIndexEntry(empty);
      expect(labeledResult).toEqual({ status: 'observed', wellFormed: true });
      expect(emptyResult).toEqual({ status: 'observed', wellFormed: true });
      expect(JSON.stringify(labeledResult)).not.toContain('referral fax');
      expect(JSON.stringify(emptyResult)).not.toContain('referral fax');
      expect(checker).toHaveBeenCalledTimes(2);
      expect(checker).toHaveBeenNthCalledWith(1, labeled);
      expect(checker).toHaveBeenNthCalledWith(2, empty);
      expect({ labeled, empty }).toEqual(before);
    } finally {
      checker.mockRestore();
    }
  });

  it('refuses producer failures with no exception text', () => {
    const cases: ReadonlyArray<{
      readonly entry: Parameters<typeof observeSearchIndexEntry>[0];
      readonly sentinel: string;
      readonly leak: string;
    }> = [
      { entry: row({ versionNo: 0 }), sentinel: 'positive integer', leak: 'positive integer' },
      { entry: row({ versionNo: 1.5 }), sentinel: 'positive integer', leak: '1.5' },
      { entry: row({ docType: 'Referral' }), sentinel: 'descriptor tokens', leak: 'Referral' },
      { entry: row({ searchTerms: '' }), sentinel: 'descriptor tokens', leak: 'descriptor tokens' },
      {
        entry: row({ searchTerms: 'patient@example' }),
        sentinel: 'descriptor tokens',
        leak: 'patient@example',
      },
      {
        entry: row({ tenantId: 'Synthetic-Tenant' }),
        sentinel: 'Synthetic-Tenant',
        leak: 'Synthetic-Tenant',
      },
    ];
    const checker = vi.spyOn(records, 'assertSearchIndexEntryWellFormed');
    const search = vi.spyOn(records, 'scopedSearch');
    try {
      for (const { entry, sentinel, leak } of cases) {
        let message = '';
        try {
          records.assertSearchIndexEntryWellFormed(entry as records.SearchIndexEntry);
        } catch (error) {
          expect(error).toBeInstanceOf(DocumentError);
          message = error instanceof DocumentError ? error.message : '';
        }
        expect(message).toContain(sentinel);
        checker.mockClear();
        const before = structuredClone(entry);
        const result = observeSearchIndexEntry(entry);
        expect(result).toEqual({ status: 'refused', code: 'invalid-index' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(result).not.toHaveProperty('wellFormed');
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(message);
        expect(encoded).not.toContain(leak);
        expect(entry).toEqual(before);
        expect(checker).toHaveBeenCalledTimes(1);
      }
      expect(search).not.toHaveBeenCalled();
    } finally {
      checker.mockRestore();
      search.mockRestore();
    }
  });

  it('refuses an unknown segment or partition tag before the checker', () => {
    const cases = [
      row({ segments: ['imaging'] }),
      row({ partitionTags: ['phi'] }),
    ];
    const checker = vi.spyOn(records, 'assertSearchIndexEntryWellFormed');
    const search = vi.spyOn(records, 'scopedSearch');
    const current = vi.spyOn(records, 'currentVersion');
    const lineage = vi.spyOn(records, 'versionLineage');
    const append = vi.spyOn(records, 'appendDocumentVersion');
    try {
      for (const entry of cases) {
        expect(() =>
          records.assertSearchIndexEntryWellFormed(entry as records.SearchIndexEntry),
        ).not.toThrow();
        checker.mockClear();
        const before = structuredClone(entry);
        const result = observeSearchIndexEntry(entry);
        expect(result).toEqual({ status: 'refused', code: 'invalid-index' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(result).not.toHaveProperty('wellFormed');
        expect(JSON.stringify(result)).not.toContain('imaging');
        expect(JSON.stringify(result)).not.toContain('phi');
        expect(checker).not.toHaveBeenCalled();
        expect(entry).toEqual(before);
      }
      expect(search).not.toHaveBeenCalled();
      expect(current).not.toHaveBeenCalled();
      expect(lineage).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    } finally {
      checker.mockRestore();
      search.mockRestore();
      current.mockRestore();
      lineage.mockRestore();
      append.mockRestore();
    }
  });
});

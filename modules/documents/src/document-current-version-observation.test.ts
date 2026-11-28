import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeDocumentCurrentVersion } from './document-current-version-observation.js';
import { currentVersion, type DocumentVersion, type DocumentVersionKind } from './records.js';

const contentHash = '0'.repeat(64);
const privateKind = 'private-kind';

function row(
  versionNo: number,
  kind: DocumentVersionKind,
  superseded: boolean,
): DocumentVersion {
  return {
    versionEventId: 'synthetic-event',
    tenantId: 'synthetic-tenant',
    documentId: 'synthetic-document',
    versionNo,
    kind,
    blobRef: `blob://documents/${contentHash}`,
    contentHash,
    contentBytes: 1,
    mediaType: 'text/plain',
    actorRef: 'synthetic-actor',
    occurredAt: '2026-01-01T00:00:00Z',
    synthetic: true,
    superseded,
  };
}

function headRows(): DocumentVersion[] {
  return [
    row(1, 'original', false),
    row(2, 'amendment', false),
    row(3, 'original', true),
    row(4, 'statement-of-disagreement', false),
  ];
}

function counted(
  field: 'kind' | 'versionNo' | 'superseded',
  first: unknown,
): { readonly row: DocumentVersion; readonly reads: () => number } {
  let reads = 0;
  const value: Record<string, unknown> = { ...row(1, 'original', false) };
  Object.defineProperty(value, field, {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      if (reads > 1) throw new Error('currentVersion called');
      return first;
    },
  });
  return { row: value as unknown as DocumentVersion, reads: () => reads };
}

describe('document current version observation', () => {
  it('calls the real selector and does not append or copy the scan', () => {
    const source = readFileSync(
      new URL('./document-current-version-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('currentVersion');
    expect(source).not.toContain('appendDocumentVersion');
    expect(source).not.toContain('statement-of-disagreement');
    expect(source).not.toContain('versionNo >');
  });

  it('observes version 2 for any input order', () => {
    const forward = headRows();
    const reversed = [...headRows()].reverse();
    const shuffled = headRows();
    const mixed = [shuffled[3], shuffled[2], shuffled[0], shuffled[1]].filter(
      (version): version is DocumentVersion => version !== undefined,
    );
    expect(mixed).toHaveLength(4);
    for (const versions of [forward, reversed, mixed]) {
      const before = JSON.stringify(versions);
      const same = versions;
      const result = observeDocumentCurrentVersion(versions);
      expect(result).toEqual({
        status: 'observed',
        versionNo: currentVersion(versions)?.versionNo ?? null,
      });
      expect(result).toEqual({ status: 'observed', versionNo: 2 });
      expect(Object.isFrozen(result)).toBe(true);
      expect(JSON.stringify(versions)).toBe(before);
      expect(versions).toBe(same);
    }
  });

  it('observes a null head when no live version remains', () => {
    const empty = observeDocumentCurrentVersion([]);
    const superseded = observeDocumentCurrentVersion([
      row(1, 'original', true),
      row(2, 'amendment', true),
    ]);
    const disagreement = observeDocumentCurrentVersion([
      row(1, 'statement-of-disagreement', false),
      row(4, 'statement-of-disagreement', false),
    ]);
    expect(empty).toEqual({ status: 'observed', versionNo: null });
    expect(superseded).toEqual({ status: 'observed', versionNo: null });
    expect(disagreement).toEqual({ status: 'observed', versionNo: null });
    expect(currentVersion([])).toBeNull();
  });

  it('refuses a bad row before the selector runs', () => {
    const unknownKind = counted('kind', privateKind);
    const fractional = counted('versionNo', 1.5);
    const flag = counted('superseded', 'no');
    const results = [
      observeDocumentCurrentVersion([row(2, 'amendment', false), unknownKind.row]),
      observeDocumentCurrentVersion([fractional.row]),
      observeDocumentCurrentVersion([flag.row]),
    ];
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-version' });
      expect(Object.hasOwn(result, 'versionNo')).toBe(false);
    }
    expect(unknownKind.reads()).toBe(1);
    expect(fractional.reads()).toBe(1);
    expect(flag.reads()).toBe(1);
    const encoded = JSON.stringify(results);
    expect(encoded).not.toContain(privateKind);
    expect(encoded).not.toContain('currentVersion called');
    expect(encoded).not.toContain('"no"');
  });
});

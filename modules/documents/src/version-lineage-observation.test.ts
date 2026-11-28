import { describe, expect, it, vi } from 'vitest';

import type { DocumentVersion, DocumentVersionKind } from './records.js';
import * as records from './records.js';
import { observeVersionLineage } from './version-lineage-observation.js';

const contentHash = '0000000000000000000000000000000000000000000000000000000000000000';

function row(
  versionNo: number,
  kind: DocumentVersionKind,
  superseded: boolean,
  tenantId = 'synthetic-tenant',
): DocumentVersion {
  return {
    versionEventId: 'synthetic-event',
    tenantId,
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

function lineage(): DocumentVersion[] {
  return [
    row(2, 'amendment', false),
    row(1, 'original', true),
    row(3, 'statement-of-disagreement', false),
    row(9, 'original', false, 'other-tenant'),
  ];
}

describe('version lineage observation', () => {
  it('keeps the superseded row and the disagreement, oldest first, and drops the other tenant', () => {
    const versions = lineage();
    const before = structuredClone(versions);
    const spy = vi.spyOn(records, 'versionLineage');
    const result = observeVersionLineage(versions, 'synthetic-tenant', 'synthetic-document');
    expect(result).toEqual({ status: 'observed', versionNos: [1, 2, 3] });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(versions.map((version) => version.versionNo)).toEqual([2, 1, 3, 9]);
    expect(versions).toEqual(before);
    spy.mockRestore();
  });

  it('observes an empty lineage for an absent tenant and leaves the input order', () => {
    const versions = lineage();
    const before = structuredClone(versions);
    const result = observeVersionLineage(versions, 'absent', 'synthetic-document');
    expect(result).toEqual({ status: 'observed', versionNos: [] });
    expect(versions).toEqual(before);
  });

  it.each([
    {
      name: 'unknown kind',
      versions: () => [{ ...row(2, 'amendment', false), kind: 'draft' }],
    },
    {
      name: 'non-integer versionNo',
      versions: () => [{ ...row(2, 'amendment', false), versionNo: 1.5 }],
    },
  ])('refuses a $name before the lineage call', ({ versions }) => {
    const rows = [...lineage(), ...versions()];
    const before = structuredClone(rows);
    const spy = vi.spyOn(records, 'versionLineage');
    const result = observeVersionLineage(rows, 'synthetic-tenant', 'synthetic-document');
    expect(result).toEqual({ status: 'refused', code: 'invalid-lineage' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(spy).not.toHaveBeenCalled();
    expect(rows).toEqual(before);
    spy.mockRestore();
  });
});

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeHoldStatus } from './hold-status-observation.js';
import {
  computeHoldStatus,
  DocumentError,
  type DocumentStateRow,
  type DocumentStatus,
} from './document.js';

const contentHash = '0'.repeat(64);
const deadline = '2026-01-31T00:00:00Z';
const before = '2026-01-30T23:59:59Z';
const onDeadline = '2026-01-31T00:00:00Z';
const after = '2026-02-01T00:00:00Z';
const privateText = 'private-hold-error-text';
const times = [before, onDeadline, after] as const;

function row(status: DocumentStatus, withDeadline: boolean): DocumentStateRow {
  const base = {
    tenantId: 'synthetic-tenant',
    documentId: 'synthetic-document',
    status,
    source: 'portal_upload' as const,
    blobRef: `blob://documents/${contentHash}`,
    contentHash,
    contentBytes: 1,
    mediaType: 'text/plain',
    pageCount: 1,
    partitionTags: [] as const,
    receivedAt: '2026-01-01T00:00:00Z',
    lastEventId: 'synthetic-event',
    synthetic: true as const,
  };
  return withDeadline ? { ...base, holdUntil: deadline } : base;
}

describe('hold status observation', () => {
  it('calls the real status check and does not choose a disposition', () => {
    const source = readFileSync(new URL('./hold-status-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('computeHoldStatus');
    expect(source).not.toContain('holdDeadline');
    expect(source).not.toContain('dispositionAtHoldExpiry');
    expect(source).not.toContain('within-hold');
    expect(source).not.toContain('expired');
    expect(source).not.toContain('getTime');
  });

  it('observes the inclusive deadline for an unmatched row', () => {
    const unmatched = row('unmatched', true);
    const encoded = JSON.stringify(unmatched);
    const tags = unmatched.partitionTags;
    const expected = ['within-hold', 'expired', 'expired'] as const;
    times.forEach((asOf, index) => {
      const hold = expected[index];
      if (hold === undefined) throw new Error('fixture');
      const result = observeHoldStatus(unmatched, asOf);
      expect(result).toEqual({ status: 'observed', hold: computeHoldStatus(unmatched, asOf) });
      expect(result).toEqual({ status: 'observed', hold });
      expect(Object.isFrozen(result)).toBe(true);
    });
    expect(JSON.stringify(unmatched)).toBe(encoded);
    expect(unmatched.partitionTags).toBe(tags);
  });

  it('observes the same hold values when the row is filed', () => {
    const unmatched = row('unmatched', true);
    const filed = row('filed', true);
    for (const asOf of times) {
      const filedResult = observeHoldStatus(filed, asOf);
      const unmatchedResult = observeHoldStatus(unmatched, asOf);
      expect(filedResult).toEqual(unmatchedResult);
      expect(filedResult).toEqual({ status: 'observed', hold: computeHoldStatus(filed, asOf) });
    }
  });

  it('refuses from the thrown document error and omits its text', () => {
    const missingDeadline = row('unmatched', false);
    const badInstant = row('unmatched', true);
    expect(() => computeHoldStatus(missingDeadline, onDeadline)).toThrow(DocumentError);
    expect(() => computeHoldStatus(badInstant, privateText)).toThrow(DocumentError);
    const results = [
      observeHoldStatus(missingDeadline, onDeadline),
      observeHoldStatus(badInstant, privateText),
    ];
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-hold' });
      expect(Object.hasOwn(result, 'hold')).toBe(false);
    }
    const encoded = JSON.stringify(results);
    expect(encoded).not.toContain(privateText);
    expect(encoded).not.toContain('ISO-8601');
    expect(encoded).not.toContain('carries no hold deadline');
    expect(encoded).not.toContain('synthetic-document');
  });
});

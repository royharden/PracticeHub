import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { documentReviewDescriptor } from './document.js';
import type { DocumentStateRow } from './document.js';
import * as documents from './document.js';
import { observeDocumentReviewDescriptor } from './document-review-descriptor-observation.js';

const contentHash = '0000000000000000000000000000000000000000000000000000000000000000';

function row(status: string, overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'synthetic-tenant',
    documentId: 'synthetic-document',
    status,
    source: 'portal_upload',
    blobRef: `blob://documents/${contentHash}`,
    contentHash,
    contentBytes: 1,
    mediaType: 'text/plain',
    pageCount: 1,
    partitionTags: [] as const,
    receivedAt: '2026-01-01T00:00:00Z',
    holdUntil: '2026-01-31T00:00:00Z',
    lastEventId: 'synthetic-event',
    synthetic: true as const,
    ...overrides,
  };
}

describe('document review descriptor observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls documentReviewDescriptor for an unmatched row', () => {
    const source = readFileSync(
      new URL('./document-review-descriptor-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('documentReviewDescriptor');
    expect(source).not.toContain('unmatched-patient-resolution');
    expect(source).not.toContain('quarantine-review');
    expect(source).not.toContain('foldDocumentState');
    expect(source).not.toContain('receiveDocument');
    expect(source).not.toContain('holdDeadline');
    expect(source).not.toContain('computeHoldStatus');
    expect(source).not.toContain('dispositionAtHoldExpiry');
    expect(source).not.toContain('admin');
    expect(source).not.toContain('holdUntil');

    const input = row('unmatched');
    const before = structuredClone(input);
    const expected = documentReviewDescriptor(input as DocumentStateRow);
    const producer = vi.spyOn(documents, 'documentReviewDescriptor');
    const fold = vi.spyOn(documents, 'foldDocumentState');
    const receive = vi.spyOn(documents, 'receiveDocument');
    const deadline = vi.spyOn(documents, 'holdDeadline');
    const hold = vi.spyOn(documents, 'computeHoldStatus');
    const expiry = vi.spyOn(documents, 'dispositionAtHoldExpiry');

    const result = observeDocumentReviewDescriptor(input);

    expect(expected).toEqual({
      origin: 'admin',
      subjectRef: 'synthetic-document',
      tenantId: 'synthetic-tenant',
      summary: 'unmatched-patient-resolution',
    });
    expect(result).toEqual({ status: 'observed', ...expected });
    expect(Object.isFrozen(result)).toBe(true);
    expect(result).not.toHaveProperty('holdUntil');
    expect(result).not.toHaveProperty('workItemId');
    expect(input).toEqual(before);
    Object.assign(input, { status: 'filed' });
    expect(result).toEqual({
      status: 'observed',
      origin: 'admin',
      subjectRef: 'synthetic-document',
      tenantId: 'synthetic-tenant',
      summary: 'unmatched-patient-resolution',
    });
    expect(producer).toHaveBeenCalledTimes(1);
    expect(fold).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
    expect(deadline).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(expiry).not.toHaveBeenCalled();
  });

  it('records the quarantine summary for the same row', () => {
    const input = row('quarantined');
    const before = structuredClone(input);
    const expected = documentReviewDescriptor(input as DocumentStateRow);
    const producer = vi.spyOn(documents, 'documentReviewDescriptor');

    const result = observeDocumentReviewDescriptor(input);

    expect(expected.summary).toBe('quarantine-review');
    expect(expected.origin).toBe('admin');
    expect(expected.subjectRef).toBe('synthetic-document');
    expect(result).toEqual({ status: 'observed', ...expected });
    expect(result).not.toHaveProperty('holdUntil');
    expect(input).toEqual(before);
    expect(producer).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-review status from the helper and returns no exception text', () => {
    const producer = vi.spyOn(documents, 'documentReviewDescriptor');
    for (const status of ['received', 'filed', 'disposed', 'redirected']) {
      const input = row(status);
      const before = structuredClone(input);
      const result = observeDocumentReviewDescriptor(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-review' });
      expect(result).not.toHaveProperty('message');
      expect(result).not.toHaveProperty('summary');
      expect(result).not.toHaveProperty('origin');
      expect(Object.isFrozen(result)).toBe(true);
      expect(input).toEqual(before);
    }
    expect(producer).toHaveBeenCalledTimes(4);
  });

  it('refuses a bad id or a non-synthetic row before the helper', () => {
    const producer = vi.spyOn(documents, 'documentReviewDescriptor');
    const cases = [
      row('unmatched', { tenantId: 'Synthetic-tenant' }),
      row('unmatched', { documentId: '' }),
      row('unmatched', { documentId: 'a'.repeat(65) }),
      row('quarantined', { synthetic: false }),
      null,
    ];
    for (const input of cases) {
      const before = typeof input === 'object' && input !== null ? structuredClone(input) : input;
      const result = observeDocumentReviewDescriptor(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-review' });
      expect(result).not.toHaveProperty('summary');
      expect(Object.isFrozen(result)).toBe(true);
      expect(input).toEqual(before);
    }
    expect(producer).not.toHaveBeenCalled();
  });
});

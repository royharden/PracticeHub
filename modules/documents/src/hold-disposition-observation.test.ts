import { describe, expect, it, vi } from 'vitest';

import { observeHoldDisposition } from './hold-disposition-observation.js';
import type { DocumentSource, DocumentStateRow } from './document.js';
import * as documents from './document.js';

const contentHash = '0000000000000000000000000000000000000000000000000000000000000000';
const beforeDeadline = '2026-01-30T23:59:59Z';
const atDeadline = '2026-01-31T00:00:00Z';

function row(source: DocumentSource, holdUntil?: string): DocumentStateRow {
  return {
    tenantId: 'synthetic-tenant',
    documentId: 'synthetic-document',
    status: 'unmatched',
    source,
    blobRef: `blob://documents/${contentHash}`,
    contentHash,
    contentBytes: 1,
    mediaType: 'text/plain',
    pageCount: 1,
    partitionTags: [],
    receivedAt: '2026-01-01T00:00:00Z',
    ...(holdUntil === undefined ? {} : { holdUntil }),
    lastEventId: 'synthetic-event',
    synthetic: true,
  };
}

function held(source: DocumentSource): DocumentStateRow {
  return row(source, atDeadline);
}

describe('hold disposition observation', () => {
  it.each(['inbound_fax', 'partner_exchange'] as const)(
    'observes returned for %s before and at the deadline',
    (source) => {
      const open = held(source);
      const due = held(source);
      const beforeOpen = structuredClone(open);
      const beforeDue = structuredClone(due);
      expect(observeHoldDisposition(open, beforeDeadline)).toEqual({
        status: 'observed',
        expired: false,
        disposition: 'returned',
      });
      const at = observeHoldDisposition(due, atDeadline);
      expect(at).toEqual({ status: 'observed', expired: true, disposition: 'returned' });
      if (at.status !== 'observed') throw new Error('expected an observed disposition');
      expect(Object.keys(at)).toEqual(['status', 'expired', 'disposition']);
      expect(open).toEqual(beforeOpen);
      expect(due).toEqual(beforeDue);
    },
  );

  it.each(['portal_upload', 'staff_scan', 'api_import'] as const)(
    'observes destroyed for %s before and at the deadline',
    (source) => {
      const open = held(source);
      const due = held(source);
      const beforeOpen = structuredClone(open);
      expect(observeHoldDisposition(open, beforeDeadline)).toEqual({
        status: 'observed',
        expired: false,
        disposition: 'destroyed',
      });
      expect(observeHoldDisposition(due, atDeadline)).toEqual({
        status: 'observed',
        expired: true,
        disposition: 'destroyed',
      });
      expect(open).toEqual(beforeOpen);
    },
  );

  it('refuses a missing hold from DocumentError with no exception text', () => {
    const open = row('portal_upload');
    const before = structuredClone(open);
    const spy = vi.spyOn(documents, 'dispositionAtHoldExpiry');
    const result = observeHoldDisposition(open, atDeadline);
    const body = JSON.stringify(result);
    expect(result).toEqual({ status: 'refused', code: 'invalid-disposition' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(body).not.toContain('DocumentError');
    expect(body).not.toContain('carries no hold');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(open).toEqual(before);
    spy.mockRestore();
  });

  it('refuses an asOf that is not an ISO UTC instant from DocumentError', () => {
    const open = held('inbound_fax');
    const before = structuredClone(open);
    const spy = vi.spyOn(documents, 'dispositionAtHoldExpiry');
    const result = observeHoldDisposition(open, '2026-01-30T23:59:59-04:00');
    const body = JSON.stringify(result);
    expect(result).toEqual({ status: 'refused', code: 'invalid-disposition' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(body).not.toContain('DocumentError');
    expect(body).not.toContain('ISO-8601');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(open).toEqual(before);
    spy.mockRestore();
  });

  it('refuses an unknown source before the helper call', () => {
    const open = { ...held('portal_upload'), source: 'courier' };
    const before = structuredClone(open);
    const spy = vi.spyOn(documents, 'dispositionAtHoldExpiry');
    const result = observeHoldDisposition(open, atDeadline);
    expect(result).toEqual({ status: 'refused', code: 'invalid-disposition' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(spy).not.toHaveBeenCalled();
    expect(open).toEqual(before);
    spy.mockRestore();
  });
});

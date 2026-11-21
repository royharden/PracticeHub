import { describe, expect, it, vi } from 'vitest';

import { observeFaxUrgentSweep } from './fax-urgent-sweep-observation.js';
import * as fax from './fax-routing.js';

function row(
  documentId: string,
  signal: string,
  dueAt: string,
  overrides: {
    readonly tenantId?: unknown;
    readonly subjectRef?: unknown;
    readonly faxId?: unknown;
    readonly receivedAt?: unknown;
    readonly afterHoursRouteRef?: unknown;
    readonly evidenceRef?: unknown;
    readonly idempotencyKey?: unknown;
    readonly purpose?: unknown;
    readonly synthetic?: unknown;
  } = {},
) {
  return {
    tenantId: 'synthetic-tenant',
    subjectRef: 'synthetic-subject',
    faxId: 'synthetic-fax',
    documentId,
    signal,
    receivedAt: '2026-01-01T00:00:00Z',
    dueAt,
    afterHoursRouteRef: 'synthetic-route',
    evidenceRef: 'synthetic-evidence',
    idempotencyKey: 'synthetic-key',
    purpose: 'urgent-fax-review',
    synthetic: true,
    ...overrides,
  };
}

const asOf = '2026-01-02T00:00:00Z';

function queue() {
  return [
    row('synthetic-uncertain', 'uncertain', '2026-01-01T00:00:00Z'),
    row('synthetic-b', 'positive', '2026-01-02T00:00:00Z'),
    row('synthetic-z', 'positive', '2026-01-01T00:00:00Z'),
    row('synthetic-a', 'positive', '2026-01-01T00:00:00Z'),
    row('synthetic-future', 'positive', '2026-01-03T00:00:00Z'),
  ];
}

describe('fax urgent sweep observation', () => {
  it('returns due document ids with positive signals ahead of uncertain', () => {
    const input = queue();
    const before = structuredClone(input);
    const order = input.map((item) => item.documentId);
    const spy = vi.spyOn(fax, 'sweepUrgentFaxReviews');
    const cover = vi.spyOn(fax, 'assertExactPageCover');
    const confirm = vi.spyOn(fax, 'confirmFaxRouting');
    const pattern = vi.spyOn(fax, 'evaluateFaxSenderPattern');
    try {
      const result = observeFaxUrgentSweep(input, asOf);
      expect(result).toEqual({
        status: 'observed',
        documentIds: ['synthetic-a', 'synthetic-z', 'synthetic-b', 'synthetic-uncertain'],
      });
      expect(Object.keys(result)).toEqual(['status', 'documentIds']);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(cover).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(pattern).not.toHaveBeenCalled();
      expect(input.map((item) => item.documentId)).toEqual(order);
      expect(input).toEqual(before);
    } finally {
      spy.mockRestore();
      cover.mockRestore();
      confirm.mockRestore();
      pattern.mockRestore();
    }
  });

  it('observes an empty list and keeps a row due exactly at as-of', () => {
    const empty: readonly unknown[] = [];
    const dueNow = [row('synthetic-b', 'positive', asOf)];
    const before = structuredClone(dueNow);
    const spy = vi.spyOn(fax, 'sweepUrgentFaxReviews');
    try {
      expect(observeFaxUrgentSweep(empty, asOf)).toEqual({
        status: 'observed',
        documentIds: [],
      });
      expect(observeFaxUrgentSweep(dueNow, asOf)).toEqual({
        status: 'observed',
        documentIds: ['synthetic-b'],
      });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(dueNow).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    {
      name: 'two tenants',
      pending: () => [
        row('synthetic-a', 'positive', '2026-01-01T00:00:00Z'),
        row('synthetic-b', 'positive', '2026-01-01T00:00:00Z', { tenantId: 'other-tenant' }),
      ],
      at: asOf,
    },
    {
      name: 'asOf date',
      pending: () => [row('synthetic-a', 'positive', '2026-01-01T00:00:00Z')],
      at: '2026-01-01',
    },
    {
      name: 'dueAt date',
      pending: () => [row('synthetic-a', 'positive', '2026-01-01')],
      at: asOf,
    },
    {
      name: 'after-hours ref Synthetic Route',
      pending: () => [
        row('synthetic-a', 'positive', '2026-01-01T00:00:00Z', {
          afterHoursRouteRef: 'Synthetic Route',
        }),
      ],
      at: asOf,
    },
  ])('refuses $name from DocumentError with no exception text', ({ pending, at }) => {
    const value = pending();
    const before = structuredClone(value);
    const spy = vi.spyOn(fax, 'sweepUrgentFaxReviews');
    try {
      const result = observeFaxUrgentSweep(value, at);
      const body = JSON.stringify(result);
      expect(result).toEqual({ status: 'refused', code: 'invalid-sweep' });
      expect(Object.keys(result)).toEqual(['status', 'code']);
      expect(body).not.toContain('DocumentError');
      expect(body).not.toContain('lower-case');
      expect(body).not.toContain('ISO-8601');
      expect(body).not.toContain('one tenant');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(value).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    {
      name: 'signal negative',
      pending: () => [row('synthetic-a', 'negative', '2026-01-01T00:00:00Z')],
    },
    {
      name: 'purpose intake',
      pending: () => [
        row('synthetic-a', 'positive', '2026-01-01T00:00:00Z', { purpose: 'intake' }),
      ],
    },
    {
      name: 'synthetic false',
      pending: () => [
        row('synthetic-a', 'positive', '2026-01-01T00:00:00Z', { synthetic: false }),
      ],
    },
    {
      name: 'empty idempotency key',
      pending: () => [
        row('synthetic-a', 'positive', '2026-01-01T00:00:00Z', { idempotencyKey: '' }),
      ],
    },
    {
      name: 'offset receivedAt',
      pending: () => [
        row('synthetic-a', 'positive', '2026-01-01T00:00:00Z', {
          receivedAt: '2026-01-01T00:00:00-04:00',
        }),
      ],
    },
  ])('refuses $name before the helper call', ({ pending }) => {
    const value = pending();
    const before = structuredClone(value);
    const spy = vi.spyOn(fax, 'sweepUrgentFaxReviews');
    try {
      const result = observeFaxUrgentSweep(value, asOf);
      expect(result).toEqual({ status: 'refused', code: 'invalid-sweep' });
      expect(Object.keys(result)).toEqual(['status', 'code']);
      expect(spy).not.toHaveBeenCalled();
      expect(value).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
});

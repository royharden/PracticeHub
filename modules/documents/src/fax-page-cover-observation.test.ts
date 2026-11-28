import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { DocumentError } from './document.js';
import { observeFaxPageCover } from './fax-page-cover-observation.js';
import * as fax from './fax-routing.js';

function group(
  groupId: string,
  pages: readonly number[],
  documentType: string,
  confidence: number,
  evidence: Parameters<typeof observeFaxPageCover>[0][number]['identityEvidence'] = {
    facts: {},
    observedAttributeNames: [],
    evidenceRef: 'synthetic-evidence',
  },
): Parameters<typeof observeFaxPageCover>[0][number] {
  return {
    groupId,
    pages,
    documentType,
    confidence,
    identityEvidence: evidence,
  };
}

describe('observeFaxPageCover', () => {
  it('calls the real cover check and does not name the routing helpers', () => {
    const source = readFileSync(
      new URL('./fax-page-cover-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('assertExactPageCover');
    expect(source).not.toContain('confirmFaxRouting');
    expect(source).not.toContain('sweepUrgentFaxReviews');
    expect(source).not.toContain('evaluateFaxSenderPattern');
    expect(source).not.toContain('owners');
    expect(source).not.toContain('for (let page');
  });

  it('observes one referral page and does not echo identity facts', () => {
    const groups = [group('synthetic-group', [1], 'referral', 1)];
    const before = structuredClone(groups);
    const cover = vi.spyOn(fax, 'assertExactPageCover');
    const confirm = vi.spyOn(fax, 'confirmFaxRouting');
    try {
      const result = observeFaxPageCover(groups, 1);
      expect(result).toEqual({ status: 'observed', covered: true });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.keys(result).sort()).toEqual(['covered', 'status']);
      expect(JSON.stringify(result)).not.toContain('synthetic-evidence');
      expect(cover).toHaveBeenCalledTimes(1);
      expect(cover).toHaveBeenCalledWith(groups, 1);
      expect(confirm).not.toHaveBeenCalled();
      expect(groups).toEqual(before);
    } finally {
      cover.mockRestore();
      confirm.mockRestore();
    }
  });

  it('observes a two-group cover, type other, and a known attribute name', () => {
    const split = [
      group('synthetic-group', [1], 'outside-records', 0),
      group('synthetic-other', [2], 'signed-form', 1),
    ];
    const other = [group('synthetic-group', [1], 'other', 1)];
    const named = [
      group('synthetic-group', [1], 'referral', 1, {
        facts: { marker: 'do-not-echo' },
        observedAttributeNames: ['patient-name'],
        evidenceRef: 'synthetic-evidence',
      }),
    ];
    const before = structuredClone({ split, other, named });
    const cover = vi.spyOn(fax, 'assertExactPageCover');
    try {
      expect(observeFaxPageCover(split, 2)).toEqual({ status: 'observed', covered: true });
      expect(observeFaxPageCover(other, 1)).toEqual({ status: 'observed', covered: true });
      const namedResult = observeFaxPageCover(named, 1);
      expect(namedResult).toEqual({ status: 'observed', covered: true });
      expect(JSON.stringify(namedResult)).not.toContain('do-not-echo');
      expect(JSON.stringify(namedResult)).not.toContain('patient-name');
      expect(cover).toHaveBeenCalledTimes(3);
      expect({ split, other, named }).toEqual(before);
    } finally {
      cover.mockRestore();
    }
  });

  it('refuses producer failures with no exception text', () => {
    const cases: ReadonlyArray<{
      readonly groups: Parameters<typeof observeFaxPageCover>[0];
      readonly pageCount: number;
      readonly sentinel: string;
      readonly leak: string;
    }> = [
      {
        groups: [group('synthetic-group', [1], 'referral', 1)],
        pageCount: 0,
        sentinel: 'positive integer',
        leak: 'positive integer',
      },
      {
        groups: [],
        pageCount: 1,
        sentinel: 'at least one page group',
        leak: 'at least one page group',
      },
      {
        groups: [group('synthetic-group', [], 'referral', 1)],
        pageCount: 1,
        sentinel: 'has no pages',
        leak: 'has no pages',
      },
      {
        groups: [group('synthetic-group', [1], 'referral', 1)],
        pageCount: 2,
        sentinel: 'missing',
        leak: 'page 2',
      },
      {
        groups: [
          group('synthetic-group', [1], 'referral', 1),
          group('synthetic-other', [1], 'other', 1),
        ],
        pageCount: 1,
        sentinel: 'assigned twice',
        leak: 'assigned twice',
      },
      {
        groups: [
          group('synthetic-group', [1], 'referral', 1),
          group('synthetic-group', [2], 'other', 1),
        ],
        pageCount: 2,
        sentinel: 'proposed twice',
        leak: 'proposed twice',
      },
      {
        groups: [group('synthetic-group', [1], 'Referral', 1)],
        pageCount: 1,
        sentinel: 'unknown fax document type',
        leak: 'Referral',
      },
      {
        groups: [group('synthetic-group', [1], 'referral', 1.1)],
        pageCount: 1,
        sentinel: 'normalized',
        leak: '1.1',
      },
      {
        groups: [group('synthetic-group', [0], 'referral', 1)],
        pageCount: 1,
        sentinel: 'outside received range',
        leak: 'page 0',
      },
      {
        groups: [
          group('synthetic-group', [1], 'referral', 1, {
            facts: {},
            observedAttributeNames: [],
            evidenceRef: 'synthetic evidence',
          }),
        ],
        pageCount: 1,
        sentinel: 'lower-case reference',
        leak: 'synthetic evidence',
      },
    ];
    const cover = vi.spyOn(fax, 'assertExactPageCover');
    const confirm = vi.spyOn(fax, 'confirmFaxRouting');
    try {
      for (const request of cases) {
        let message = '';
        try {
          fax.assertExactPageCover(
            request.groups as readonly fax.ProposedFaxPageGroup[],
            request.pageCount,
          );
        } catch (error) {
          expect(error).toBeInstanceOf(DocumentError);
          message = error instanceof DocumentError ? error.message : '';
        }
        expect(message).toContain(request.sentinel);
        cover.mockClear();
        const before = structuredClone(request);
        const result = observeFaxPageCover(request.groups, request.pageCount);
        expect(result).toEqual({ status: 'refused', code: 'invalid-page-cover' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(result).not.toHaveProperty('covered');
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(message);
        expect(encoded).not.toContain(request.leak);
        expect(request).toEqual(before);
        expect(cover).toHaveBeenCalledTimes(1);
      }
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      cover.mockRestore();
      confirm.mockRestore();
    }
  });

  it('refuses an unknown attribute name before the cover check', () => {
    const groups = [
      group('synthetic-group', [1], 'referral', 1, {
        facts: {},
        observedAttributeNames: ['diagnosis'],
        evidenceRef: 'synthetic-evidence',
      }),
    ];
    const cover = vi.spyOn(fax, 'assertExactPageCover');
    const confirm = vi.spyOn(fax, 'confirmFaxRouting');
    const sweep = vi.spyOn(fax, 'sweepUrgentFaxReviews');
    const sender = vi.spyOn(fax, 'evaluateFaxSenderPattern');
    try {
      expect(() =>
        fax.assertExactPageCover(groups as readonly fax.ProposedFaxPageGroup[], 1),
      ).not.toThrow();
      cover.mockClear();
      const before = structuredClone(groups);
      const result = observeFaxPageCover(groups, 1);
      expect(result).toEqual({ status: 'refused', code: 'invalid-page-cover' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('covered');
      expect(JSON.stringify(result)).not.toContain('diagnosis');
      expect(cover).not.toHaveBeenCalled();
      expect(groups).toEqual(before);
      expect(confirm).not.toHaveBeenCalled();
      expect(sweep).not.toHaveBeenCalled();
      expect(sender).not.toHaveBeenCalled();
    } finally {
      cover.mockRestore();
      confirm.mockRestore();
      sweep.mockRestore();
      sender.mockRestore();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';

import { observeFaxSenderPattern } from './fax-sender-pattern-observation.js';
import * as fax from './fax-routing.js';

function pattern(
  overrides: {
    readonly outcomes?: readonly { readonly outcome: string }[];
    readonly outreachThreshold?: number;
    readonly perFaxMinimumConfidence?: number;
    readonly tenantId?: string;
    readonly senderRef?: string;
    readonly perSenderNoteRef?: string;
  } = {},
) {
  return {
    tenantId: overrides.tenantId ?? 'synthetic-tenant',
    senderRef: overrides.senderRef ?? 'synthetic-sender',
    outcomes: overrides.outcomes ?? [
      { outcome: 'matched' },
      { outcome: 'unmatched' },
      { outcome: 'unidentifiable' },
    ],
    outreachThreshold: overrides.outreachThreshold ?? 2,
    perFaxMinimumConfidence: overrides.perFaxMinimumConfidence ?? 1,
    ...(overrides.perSenderNoteRef === undefined
      ? {}
      : { perSenderNoteRef: overrides.perSenderNoteRef }),
  };
}

describe('fax sender pattern observation', () => {
  it('counts the two non-matched outcomes and flags outreach at threshold 2', () => {
    const input = pattern();
    const before = structuredClone(input);
    const spy = vi.spyOn(fax, 'evaluateFaxSenderPattern');
    const atTwo = observeFaxSenderPattern(input);
    const atThree = observeFaxSenderPattern(pattern({ outreachThreshold: 3 }));
    expect(atTwo).toEqual({
      status: 'observed',
      patternCount: 2,
      flagPracticeManagerOutreach: true,
      matchPolicyUnchanged: true,
      perSenderNoteRef: null,
    });
    expect(atThree).toEqual({
      status: 'observed',
      patternCount: 2,
      flagPracticeManagerOutreach: false,
      matchPolicyUnchanged: true,
      perSenderNoteRef: null,
    });
    if (atTwo.status !== 'observed') throw new Error('expected an observed pattern');
    expect(Object.keys(atTwo)).toEqual([
      'status',
      'patternCount',
      'flagPracticeManagerOutreach',
      'matchPolicyUnchanged',
      'perSenderNoteRef',
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(input).toEqual(before);
    spy.mockRestore();
  });

  it('observes a zero count for only matched outcomes and for an empty list', () => {
    const matched = pattern({
      outcomes: [{ outcome: 'matched' }, { outcome: 'matched' }, { outcome: 'matched' }],
      outreachThreshold: 1,
    });
    const empty = pattern({ outcomes: [], outreachThreshold: 1 });
    const beforeMatched = structuredClone(matched);
    expect(observeFaxSenderPattern(matched)).toEqual({
      status: 'observed',
      patternCount: 0,
      flagPracticeManagerOutreach: false,
      matchPolicyUnchanged: true,
      perSenderNoteRef: null,
    });
    expect(observeFaxSenderPattern(empty)).toEqual({
      status: 'observed',
      patternCount: 0,
      flagPracticeManagerOutreach: false,
      matchPolicyUnchanged: true,
      perSenderNoteRef: null,
    });
    expect(matched).toEqual(beforeMatched);
  });

  it('observes confidence 0 and copies a sender note without changing match policy', () => {
    const open = pattern({ perFaxMinimumConfidence: 0 });
    const noted = pattern({ perSenderNoteRef: 'note:synthetic' });
    const before = structuredClone(noted);
    expect(observeFaxSenderPattern(open)).toEqual({
      status: 'observed',
      patternCount: 2,
      flagPracticeManagerOutreach: true,
      matchPolicyUnchanged: true,
      perSenderNoteRef: null,
    });
    expect(observeFaxSenderPattern(noted)).toEqual({
      status: 'observed',
      patternCount: 2,
      flagPracticeManagerOutreach: true,
      matchPolicyUnchanged: true,
      perSenderNoteRef: 'note:synthetic',
    });
    expect(noted).toEqual(before);
  });

  it.each([
    { name: 'confidence 1.1', input: () => pattern({ perFaxMinimumConfidence: 1.1 }) },
    { name: 'confidence -0.1', input: () => pattern({ perFaxMinimumConfidence: -0.1 }) },
    { name: 'threshold 0', input: () => pattern({ outreachThreshold: 0 }) },
    { name: 'threshold 1.5', input: () => pattern({ outreachThreshold: 1.5 }) },
    { name: 'tenant Synthetic', input: () => pattern({ tenantId: 'Synthetic' }) },
    { name: 'sender Sender', input: () => pattern({ senderRef: 'Sender' }) },
    {
      name: 'note with a space',
      input: () => pattern({ perSenderNoteRef: 'note synthetic' }),
    },
  ])('refuses $name from DocumentError with no exception text', ({ input }) => {
    const value = input();
    const before = structuredClone(value);
    const spy = vi.spyOn(fax, 'evaluateFaxSenderPattern');
    const result = observeFaxSenderPattern(value);
    const body = JSON.stringify(result);
    expect(result).toEqual({ status: 'refused', code: 'invalid-sender-pattern' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(body).not.toContain('DocumentError');
    expect(body).not.toContain('lower-case');
    expect(body).not.toContain('positive integer');
    expect(body).not.toContain('normalized between');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(value).toEqual(before);
    spy.mockRestore();
  });

  it('refuses an unknown outcome before the helper call', () => {
    const input = pattern({
      outcomes: [{ outcome: 'matched' }, { outcome: 'quarantined' }],
    });
    const before = structuredClone(input);
    const spy = vi.spyOn(fax, 'evaluateFaxSenderPattern');
    const result = observeFaxSenderPattern(input);
    expect(result).toEqual({ status: 'refused', code: 'invalid-sender-pattern' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(spy).not.toHaveBeenCalled();
    expect(input).toEqual(before);
    spy.mockRestore();
  });
});

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeHoldDeadline } from './hold-deadline-observation.js';
import { DocumentError, holdDeadline } from './document.js';

const opened = '2026-01-01T00:00:00Z';
const openedWithFraction = '2026-01-01T00:00:00.400Z';
const privateText = 'private-deadline-error-text';

describe('hold deadline observation', () => {
  it('calls the real clock and does not copy the day addition', () => {
    const source = readFileSync(new URL('./hold-deadline-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('holdDeadline');
    expect(source).not.toContain('computeHoldStatus');
    expect(source).not.toContain('dispositionAtHoldExpiry');
    expect(source).not.toContain('defaultHoldPeriodDays');
    expect(source).not.toContain('86400000');
    expect(source).not.toContain('24 * 60');
  });

  it('observes the producer default and a one-day hold', () => {
    const omitted = observeHoldDeadline(opened);
    const oneDay = observeHoldDeadline(opened, 1);
    expect(omitted).toEqual({ status: 'observed', deadline: holdDeadline(opened) });
    expect(oneDay).toEqual({ status: 'observed', deadline: holdDeadline(opened, 1) });
    expect(omitted).toEqual({ status: 'observed', deadline: '2026-01-31T00:00:00Z' });
    expect(oneDay).toEqual({ status: 'observed', deadline: '2026-01-02T00:00:00Z' });
    expect(Object.isFrozen(omitted)).toBe(true);
    expect(Object.isFrozen(oneDay)).toBe(true);
    expect(opened).toBe('2026-01-01T00:00:00Z');
  });

  it('drops sub-second digits', () => {
    const result = observeHoldDeadline(openedWithFraction, 1);
    expect(result).toEqual({
      status: 'observed',
      deadline: holdDeadline(openedWithFraction, 1),
    });
    expect(result).toEqual({ status: 'observed', deadline: '2026-01-02T00:00:00Z' });
    expect(openedWithFraction).toBe('2026-01-01T00:00:00.400Z');
  });

  it('refuses from the thrown document error and omits its text', () => {
    const cases: ReadonlyArray<readonly [string, number | undefined]> = [
      [opened, 0],
      [opened, -1],
      [opened, 1.5],
      [privateText, undefined],
    ];
    const results = cases.map(([receivedAt, days]) => {
      expect(() =>
        days === undefined ? holdDeadline(receivedAt) : holdDeadline(receivedAt, days),
      ).toThrow(DocumentError);
      return days === undefined
        ? observeHoldDeadline(receivedAt)
        : observeHoldDeadline(receivedAt, days);
    });
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-deadline' });
      expect(Object.hasOwn(result, 'deadline')).toBe(false);
    }
    const encoded = JSON.stringify(results);
    expect(encoded).not.toContain(privateText);
    expect(encoded).not.toContain('ISO-8601');
    expect(encoded).not.toContain('positive integer');
    expect(encoded).not.toContain('holdPeriodDays');
  });
});

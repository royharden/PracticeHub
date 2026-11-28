import { describe, expect, it } from 'vitest';
import { activationConsoleChromeLabels } from './activation-console-chrome-labels.js';

const EXPECTED = {
  status: 'labels',
  title: 'Activation console',
  intro:
    'States come from the supplied snapshot. A request does not activate a module.',
  refresh: 'Refresh activation snapshot',
  emptyTarget: 'Choose a target state',
  submit: 'Request transition',
  caption: 'Module activation states and transition requirements',
  columns: ['Module', 'Current state', 'Requirements', 'Request'],
} as const;

describe('activationConsoleChromeLabels', () => {
  it('returns the fixed label set and takes no snapshot or draft', () => {
    expect(activationConsoleChromeLabels.length).toBe(0);
    expect(activationConsoleChromeLabels()).toEqual(EXPECTED);
  });

  it('states that a request does not activate a module and is not an acceptance statement', () => {
    const labels = activationConsoleChromeLabels();
    expect(labels.intro).toContain('A request does not activate a module.');
    expect(labels.submit).toBe('Request transition');
    expect(labels.submit.toLowerCase()).not.toContain('accept');
  });

  it('returns equal labels and a distinct columns array on each call', () => {
    const first = activationConsoleChromeLabels();
    const second = activationConsoleChromeLabels();
    expect(second).toEqual(first);
    expect(second.columns).not.toBe(first.columns);
    first.columns.push('synthetic-mutation');
    expect(second.columns).toEqual(EXPECTED.columns);
    expect(first.columns).toHaveLength(EXPECTED.columns.length + 1);
  });

  it('puts no HTML in any label', () => {
    const labels = activationConsoleChromeLabels();
    const text = [
      labels.title,
      labels.intro,
      labels.refresh,
      labels.emptyTarget,
      labels.submit,
      labels.caption,
      ...labels.columns,
    ];
    for (const label of text) {
      expect(label).not.toMatch(/[<>]/u);
    }
  });
});

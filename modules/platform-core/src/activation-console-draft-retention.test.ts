import { describe, expect, it } from 'vitest';
import { retainActivationDrafts } from './activation-console-draft-retention.js';

function draft(moduleId: string, target = 'prepared', evidence = 'ev-1', approvals = 'ap-1') {
  return { moduleId, target, evidence, approvals };
}

describe('activation draft retention after a successful load', () => {
  it('keeps unsent drafts that remain in the next snapshot', () => {
    const input = {
      drafts: [draft('mod-a', 'one', 'e-a', 'p-a'), draft('mod-b'), draft('mod-c', 'two', '', '')],
      submittedModuleId: 'mod-b',
      nextModuleIds: ['mod-c', 'mod-a', 'mod-a'],
    };
    const before = structuredClone(input);
    const result = retainActivationDrafts(input);
    expect(result).toEqual({
      status: 'retained',
      drafts: [draft('mod-a', 'one', 'e-a', 'p-a'), draft('mod-c', 'two', '', '')],
      submittedModuleId: null,
      requiresRefresh: false,
    });
    expect(input).toEqual(before);
    expect(result).not.toHaveProperty('releaseAllowed');
  });

  it('drops nothing by identity when no module was submitted', () => {
    const input = {
      drafts: [draft('mod-a', '', '', ''), draft('mod-b')],
      submittedModuleId: null,
      nextModuleIds: ['mod-b', 'mod-b', 'mod-a'],
    };
    const result = retainActivationDrafts(input);
    expect(result).toEqual({
      status: 'retained',
      drafts: [draft('mod-a', '', '', ''), draft('mod-b')],
      submittedModuleId: null,
      requiresRefresh: false,
    });
  });

  it('returns a copy that can change without changing the input', () => {
    const input = {
      drafts: [draft('mod-a', 'kept', 'evidence', 'approval')],
      submittedModuleId: null,
      nextModuleIds: ['mod-a'],
    };
    const result = retainActivationDrafts(input);
    if (result.status !== 'retained') throw new Error('expected retained drafts');
    const returned = result.drafts[0];
    if (returned === undefined) throw new Error('expected one draft');
    const mutable: { target: string } = returned;
    mutable.target = 'changed';
    expect(input.drafts[0]?.target).toBe('kept');
    expect(returned).not.toBe(input.drafts[0]);
  });

  it.each([
    { drafts: [draft(''), draft('mod-a')], submittedModuleId: null, nextModuleIds: ['mod-a'] },
    { drafts: [draft('  ')], submittedModuleId: null, nextModuleIds: ['  '] },
    { drafts: [draft('mod-a'), draft('mod-a')], submittedModuleId: null, nextModuleIds: ['mod-a'] },
    {
      drafts: [{ moduleId: 'mod-a', target: 1, evidence: '', approvals: '' }],
      submittedModuleId: null,
      nextModuleIds: ['mod-a'],
    },
    { drafts: [draft('mod-a')], submittedModuleId: '', nextModuleIds: ['mod-a'] },
    { drafts: [draft('mod-a')], submittedModuleId: '   ', nextModuleIds: ['mod-a'] },
    { drafts: [draft('mod-a')], submittedModuleId: 4, nextModuleIds: ['mod-a'] },
    { drafts: [draft('mod-a')], submittedModuleId: null, nextModuleIds: ['mod-a', 2] },
  ])('refuses invalid input without a retained list', (input) => {
    const result = retainActivationDrafts(input);
    expect(result).toEqual({ status: 'refused', code: 'invalid-draft' });
    expect(result).not.toHaveProperty('drafts');
  });
});

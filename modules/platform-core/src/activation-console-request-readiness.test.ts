import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  activationConsoleRequestReadinessMessageV1,
  assessActivationConsoleRequestReadinessV1,
  type ActivationConsoleRequestReadinessInputV1,
} from './activation-console-request-readiness.js';

const privateError = 'private-arbitrary-error-text';

function input(
  overrides: Partial<ActivationConsoleRequestReadinessInputV1> = {},
): ActivationConsoleRequestReadinessInputV1 {
  return {
    permitted: true,
    requiredEvidence: ['proof'],
    requiredApprovals: ['sign-off'],
    evidenceText: 'evidence-1',
    approvalText: 'approval-1',
    ...overrides,
  };
}

describe('activation console request readiness', () => {
  it('does not call the capability gate or a port', () => {
    const source = readFileSync(
      new URL('./activation-console-request-readiness.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain('evaluateCapabilityTransition');
    expect(source).not.toContain('requestTransition');
    expect(source).not.toContain("from './");
  });

  it('returns a frozen ready result and keeps parsed ids in first-seen order', () => {
    const requiredEvidence = ['proof-a'];
    const requiredApprovals = ['sign-off'];
    const request = {
      permitted: true,
      requiredEvidence,
      requiredApprovals,
      evidenceText: ' evidence-1, evidence-2\nevidence-1 , , evidence-3 ',
      approvalText: 'approval-1\r\n approval-1, approval-2',
      reason: 'preview-reason-must-not-appear',
    };
    const before = JSON.stringify(request);
    const result = assessActivationConsoleRequestReadinessV1(request);
    expect(result).toEqual({
      status: 'ready',
      evidenceIds: ['evidence-1', 'evidence-2', 'evidence-3'],
      approvalIds: ['approval-1', 'approval-2'],
    });
    expect(Object.isFrozen(result)).toBe(true);
    if (result.status === 'ready') {
      expect(Object.isFrozen(result.evidenceIds)).toBe(true);
      expect(Object.isFrozen(result.approvalIds)).toBe(true);
      expect(Object.hasOwn(result, 'code')).toBe(false);
    }
    expect(JSON.stringify(result)).not.toContain('preview-reason-must-not-appear');
    expect(JSON.stringify(request)).toBe(before);
    expect(request.requiredEvidence).toBe(requiredEvidence);
    expect(requiredEvidence).toEqual(['proof-a']);
    expect(requiredApprovals).toEqual(['sign-off']);
  });

  it('is ready when a required list is empty and supplied ids need not match requirement names', () => {
    const result = assessActivationConsoleRequestReadinessV1(
      input({
        requiredEvidence: [],
        requiredApprovals: [],
        evidenceText: 'other-id',
        approvalText: '',
      }),
    );
    expect(result).toEqual({
      status: 'ready',
      evidenceIds: ['other-id'],
      approvalIds: [],
    });
  });

  it('refuses a forbidden target with no id list', () => {
    const request = {
      permitted: false,
      requiredEvidence: ['proof'],
      requiredApprovals: ['sign-off'],
      get evidenceText(): string {
        throw new Error(privateError);
      },
      approvalText: 'approval-1',
    };
    const result = assessActivationConsoleRequestReadinessV1(request);
    expect(result).toEqual({ status: 'not-ready', code: 'forbidden-target' });
    expect(Object.hasOwn(result, 'evidenceIds')).toBe(false);
    expect(Object.hasOwn(result, 'approvalIds')).toBe(false);
    expect(Object.hasOwn(result, 'missing')).toBe(false);
    expect(JSON.stringify(result)).not.toContain(privateError);
  });

  it.each([
    ['evidence', { evidenceText: ' \n, ' }, ['evidence']],
    ['approvals', { approvalText: '' }, ['approvals']],
    ['both', { evidenceText: '', approvalText: ' ,\n' }, ['evidence', 'approvals']],
  ] as const)('reports missing %s ids with the public sentence', (_name, overrides, missing) => {
    const result = assessActivationConsoleRequestReadinessV1(input(overrides));
    expect(result).toEqual({
      status: 'not-ready',
      code: 'missing-ids',
      missing,
      message: activationConsoleRequestReadinessMessageV1,
    });
    expect(Object.hasOwn(result, 'evidenceIds')).toBe(false);
    expect(JSON.stringify(result)).not.toContain('proof');
  });

  it('treats a blank requirement label as still required', () => {
    const result = assessActivationConsoleRequestReadinessV1(
      input({
        requiredEvidence: [''],
        requiredApprovals: [],
        evidenceText: '   ',
        approvalText: '',
      }),
    );
    expect(result).toEqual({
      status: 'not-ready',
      code: 'missing-ids',
      missing: ['evidence'],
      message: activationConsoleRequestReadinessMessageV1,
    });
  });

  it.each([null, 1, 'true', undefined])('refuses non-boolean permitted %s', (permitted) => {
    const result = assessActivationConsoleRequestReadinessV1(input({ permitted }));
    expect(result).toEqual({ status: 'not-ready', code: 'invalid-request' });
    expect(Object.hasOwn(result, 'evidenceIds')).toBe(false);
    expect(Object.hasOwn(result, 'message')).toBe(false);
  });

  it('refuses a malformed requirement list or text without copying the thrown text', () => {
    expect(
      assessActivationConsoleRequestReadinessV1(
        input({
          requiredEvidence: ['proof', 4],
        }),
      ),
    ).toEqual({ status: 'not-ready', code: 'invalid-request' });
    const request = {
      permitted: true,
      requiredEvidence: ['proof'],
      requiredApprovals: ['sign-off'],
      evidenceText: 'evidence-1',
      get approvalText(): string {
        throw new Error(privateError);
      },
    };
    const result = assessActivationConsoleRequestReadinessV1(request);
    expect(result).toEqual({ status: 'not-ready', code: 'invalid-request' });
    expect(JSON.stringify(result)).not.toContain(privateError);
  });
});

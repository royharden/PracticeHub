import { describe, expect, it } from 'vitest';
import type { ActivationConsoleSnapshotV1 } from './activation-console-read-model.js';
import {
  projectActivationConsoleRefreshRefusalV1,
  REFRESH_REFUSED_TEXT,
} from './activation-console-refresh-refusal.js';

const FIXTURE_SENTENCE = 'Synthetic fixture: refresh unavailable.';
const FOREIGN_TENANT = 'synthetic-tenant-beta';
const FOREIGN_MODULE = 'synthetic.foreign-module-do-not-display';
const BOUND = 'synthetic-tenant-alpha';

function snapshot(
  tenantId: string,
  moduleId = 'synthetic.activation-console.demo',
  currentState = 'scaffolded',
): ActivationConsoleSnapshotV1 {
  return {
    tenantId,
    modules: [
      {
        moduleId,
        currentState,
        allowedTransitions: [
          {
            targetState: 'simulated',
            permitted: true,
            reasons: [],
            requiredApprovals: [],
            requiredEvidence: [],
          },
        ],
      },
    ],
  };
}

describe('projectActivationConsoleRefreshRefusalV1', () => {
  it('keeps the previous snapshot when refresh is rejected and drops the raw error', () => {
    const previous = snapshot(BOUND);
    const before = JSON.stringify(previous);
    const result = projectActivationConsoleRefreshRefusalV1(BOUND, previous, {
      outcome: 'rejected',
      error: FIXTURE_SENTENCE,
    });
    expect(result).toEqual({
      status: 'retained',
      code: 'refresh-unavailable',
      publicText: REFRESH_REFUSED_TEXT,
      snapshot: previous,
    });
    expect(JSON.stringify(result)).not.toContain(FIXTURE_SENTENCE);
    expect(JSON.stringify(previous)).toBe(before);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.snapshot).not.toBe(previous);
  });

  it('treats a throwing outcome as refresh-unavailable', () => {
    const previous = snapshot(BOUND);
    const outcome = new Proxy(
      {},
      {
        get() {
          throw new Error('DO-NOT-LEAK-SYNTHETIC-PKG24');
        },
      },
    );
    const result = projectActivationConsoleRefreshRefusalV1(BOUND, previous, outcome);
    expect(result.status).toBe('retained');
    if (result.status !== 'retained') {
      return;
    }
    expect(result.code).toBe('refresh-unavailable');
    expect(result.publicText).toBe(REFRESH_REFUSED_TEXT);
    expect(JSON.stringify(result)).not.toContain('DO-NOT-LEAK-SYNTHETIC-PKG24');
    expect(result.snapshot).toEqual(previous);
  });

  it.each([null, 'rejected', 42, { outcome: 'other' }, { outcome: 'resolved' }])(
    'treats malformed outcome %j as refresh-unavailable',
    (outcome) => {
      const result = projectActivationConsoleRefreshRefusalV1(BOUND, snapshot(BOUND), outcome);
      expect(result.status).toBe('retained');
      if (result.status !== 'retained') {
        return;
      }
      expect(result.code).toBe('refresh-unavailable');
      expect(result.publicText).toBe('Refresh refused.');
    },
  );

  it('retains the previous snapshot when the resolved tenant is foreign', () => {
    const previous = snapshot(BOUND);
    const result = projectActivationConsoleRefreshRefusalV1(BOUND, previous, {
      outcome: 'resolved',
      snapshot: snapshot(FOREIGN_TENANT, FOREIGN_MODULE),
    });
    expect(result).toMatchObject({
      status: 'retained',
      code: 'tenant-mismatch',
      publicText: 'Refresh refused.',
    });
    expect(result.snapshot).toEqual(previous);
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain(FOREIGN_TENANT);
    expect(encoded).not.toContain(FOREIGN_MODULE);
  });

  it.each(['', ' ', '\t\n'])('rejects blank resolved tenant %j', (tenantId) => {
    const previous = snapshot(BOUND);
    const result = projectActivationConsoleRefreshRefusalV1(BOUND, previous, {
      outcome: 'resolved',
      snapshot: snapshot(tenantId),
    });
    expect(result.status).toBe('retained');
    if (result.status !== 'retained') {
      return;
    }
    expect(result.code).toBe('tenant-mismatch');
    expect(result.snapshot.tenantId).toBe(BOUND);
  });

  it('admits a copy of the same-tenant snapshot without applying a transition', () => {
    const previous = snapshot(BOUND);
    const resolved = snapshot(BOUND, 'synthetic.activation-console.demo', 'active');
    const result = projectActivationConsoleRefreshRefusalV1(BOUND, previous, {
      outcome: 'resolved',
      snapshot: resolved,
    });
    expect(result).toEqual({ status: 'admitted', snapshot: resolved });
    expect(result.snapshot).not.toBe(resolved);
    expect(result.snapshot.modules[0]?.currentState).toBe('active');
    expect('code' in result).toBe(false);
    const live = resolved.modules[0];
    if (live !== undefined) {
      (live as { currentState: string }).currentState = 'disabled';
    }
    expect(result.snapshot.modules[0]?.currentState).toBe('active');
    expect(previous.modules[0]?.currentState).toBe('scaffolded');
  });

  it.each(['', '   '])(
    'rejects blank bound tenant %j before reading the outcome',
    (boundTenantId) => {
      const previous = snapshot(BOUND);
      const result = projectActivationConsoleRefreshRefusalV1(boundTenantId, previous, {
        outcome: 'resolved',
        snapshot: snapshot(FOREIGN_TENANT, FOREIGN_MODULE),
        error: FIXTURE_SENTENCE,
      });
      expect(result.status).toBe('retained');
      if (result.status !== 'retained') {
        return;
      }
      expect(result.code).toBe('tenant-mismatch');
      const encoded = JSON.stringify(result);
      expect(encoded).not.toContain(FOREIGN_TENANT);
      expect(encoded).not.toContain(FOREIGN_MODULE);
      expect(encoded).not.toContain(FIXTURE_SENTENCE);
    },
  );
});

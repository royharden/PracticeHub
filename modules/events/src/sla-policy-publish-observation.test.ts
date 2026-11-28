import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  observeSlaPolicyPublish,
  type SlaPolicyPublishRequestV1,
} from './sla-policy-publish-observation.js';
import * as sla from './sla.js';

const WHEN = '2026-01-01T00:00:00Z';
const WHEN_MS = '2026-01-01T00:00:00.400Z';
const CONFIG_REF = 'sla-policy:synthetic-policy:v1';
const LEAK = 'synthetic-publish-leak';

const NAMED_CHAIN = [
  { afterMinutes: 15, action: 'notify_owner' as const, target: 'synthetic-owner' },
  { afterMinutes: 15, action: 'page_oncall' as const, target: 'synthetic-rotation' },
];

function request(
  policyOverrides: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
): SlaPolicyPublishRequestV1 {
  return {
    tenantId: 'synthetic-tenant',
    actorRef: 'synthetic-actor',
    occurredAt: WHEN,
    policy: {
      policyId: 'synthetic-policy',
      version: 1,
      effectiveOn: '2026-01-01',
      memberTier: 'synthetic',
      hoursMode: 'after_hours',
      firstResponseTargetMinutes: 15,
      nextResponseTargetMinutes: 30,
      resolutionTargetMinutes: null,
      escalationChain: NAMED_CHAIN,
      quietHoursExempt: false,
      ...policyOverrides,
    },
    ...top,
  };
}

describe('observeSlaPolicyPublish', () => {
  it('calls the real publish helper and does not copy its audit literals', () => {
    const source = readFileSync(
      new URL('./sla-policy-publish-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('publishSlaPolicyVersion');
    expect(source).not.toContain('sla-policy');
    expect(source).not.toContain('assertPolicyValid');
    expect(source).not.toContain('resolveSlaPolicy');
    expect(source).not.toContain('planEscalation');
    expect(source).not.toContain('publish-sla-policy');
    expect(source).not.toContain('config-change');
    expect(source).not.toContain('.sort');
    expect(source).not.toContain('afterMinutes');
    expect(source).not.toContain('Date.parse');
    expect(source).not.toContain('new Date');
  });

  it('observes the named publish and keeps the input policy object', () => {
    const input = request();
    const policy = input.policy as sla.SlaPolicy;
    const direct = sla.publishSlaPolicyVersion({
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN,
      policy,
    });
    const result = observeSlaPolicyPublish(input);
    expect(direct.policy).toBe(policy);
    expect(result).toEqual({
      status: 'observed',
      configRef: CONFIG_REF,
      stream: 'config-change',
      action: 'publish-sla-policy',
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN,
      resolutionTargetMinutes: null,
    });
    expect(result).toEqual({
      status: 'observed',
      configRef: direct.auditInput.detail.config_ref,
      stream: direct.auditInput.stream,
      action: direct.auditInput.action,
      tenantId: direct.auditInput.tenantId,
      actorRef: direct.auditInput.actorRef,
      occurredAt: direct.auditInput.occurredAt,
      resolutionTargetMinutes: direct.policy.resolutionTargetMinutes,
    });
    expect(Object.isFrozen(result)).toBe(true);
    if (result.status === 'observed') {
      expect(Object.keys(result).sort()).toEqual([
        'action',
        'actorRef',
        'configRef',
        'occurredAt',
        'resolutionTargetMinutes',
        'status',
        'stream',
        'tenantId',
      ]);
    }
  });

  it('keeps the same config ref for a fractional instant', () => {
    const result = observeSlaPolicyPublish(request({}, { occurredAt: WHEN_MS }));
    expect(result).toEqual({
      status: 'observed',
      configRef: CONFIG_REF,
      stream: 'config-change',
      action: 'publish-sla-policy',
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN_MS,
      resolutionTargetMinutes: null,
    });
  });

  it('observes an empty chain, business hours, and equal thresholds in caller order', () => {
    const empty = observeSlaPolicyPublish(request({ escalationChain: [] }));
    const business = observeSlaPolicyPublish(request({ hoursMode: 'business' }));
    const chain = [
      { afterMinutes: 15, action: 'page_oncall' as const, target: 'synthetic-rotation' },
      { afterMinutes: 15, action: 'notify_owner' as const, target: 'synthetic-owner' },
    ];
    const input = request({ escalationChain: chain });
    const ordered = observeSlaPolicyPublish(input);
    expect(empty).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
    expect(business).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
    expect(ordered).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
    const policy = input.policy as { escalationChain: typeof chain };
    expect(policy.escalationChain).toBe(chain);
    expect(policy.escalationChain.map((step) => step.action)).toEqual([
      'page_oncall',
      'notify_owner',
    ]);
  });

  it('refuses the producer failures without audit text or a partial input', () => {
    const cases = [
      request({ firstResponseTargetMinutes: 0 }),
      request({ nextResponseTargetMinutes: 0 }),
      request({
        escalationChain: [
          { afterMinutes: 15, action: 'notify_owner', target: 'synthetic-owner' },
          { afterMinutes: 14, action: 'page_oncall', target: 'synthetic-rotation' },
        ],
      }),
      request({}, { occurredAt: '2026-01-01' }),
    ];
    const messages = cases.map((input) => {
      const policy = input.policy as sla.SlaPolicy;
      let message = '';
      try {
        sla.publishSlaPolicyVersion({
          tenantId: 'synthetic-tenant',
          actorRef: 'synthetic-actor',
          occurredAt: String(input.occurredAt),
          policy,
        });
      } catch (error) {
        expect(error).toBeInstanceOf(sla.SlaError);
        message = error instanceof sla.SlaError ? error.message : '';
      }
      expect(message.length).toBeGreaterThan(0);
      return message;
    });
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const resolveSpy = vi.spyOn(sla, 'resolveSlaPolicy');
    const planSpy = vi.spyOn(sla, 'planEscalation');
    try {
      cases.forEach((input, index) => {
        publishSpy.mockClear();
        const result = observeSlaPolicyPublish(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-publish' });
        expect(Object.hasOwn(result, 'configRef')).toBe(false);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(publishSpy).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(messages[index] ?? '');
        expect(encoded).not.toContain('synthetic-policy');
        expect(encoded).not.toContain(CONFIG_REF);
      });
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(planSpy).not.toHaveBeenCalled();
    } finally {
      publishSpy.mockRestore();
      resolveSpy.mockRestore();
      planSpy.mockRestore();
    }
  });

  it('refuses a bad id, actor, version, hours mode, or effective day before the call', () => {
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const assertSpy = vi.spyOn(sla, 'assertPolicyValid');
    const cases = [
      request({}, { tenantId: 'Synthetic-tenant' }),
      request({}, { tenantId: 'synthetic_tenant' }),
      request({ policyId: 'Synthetic-policy' }),
      request({ policyId: 'synthetic_policy' }),
      request({}, { actorRef: 'Synthetic-actor' }),
      request({}, { actorRef: 'synthetic actor' }),
      request({ version: 0 }),
      request({ version: -1 }),
      request({ hoursMode: 'urgent' }),
      request({ effectiveOn: '2026-1-01' }),
      request({ effectiveOn: '2026-01-01T00:00:00Z' }),
    ];
    try {
      for (const input of cases) {
        publishSpy.mockClear();
        assertSpy.mockClear();
        const result = observeSlaPolicyPublish(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-publish' });
        expect(publishSpy).not.toHaveBeenCalled();
        expect(assertSpy).not.toHaveBeenCalled();
        expect(JSON.stringify(result)).not.toContain(CONFIG_REF);
      }
    } finally {
      publishSpy.mockRestore();
      assertSpy.mockRestore();
    }
  });

  it('calls the publish helper once and does not call validity, resolve, or plan', () => {
    const input = request();
    const policy = input.policy as sla.SlaPolicy;
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const assertSpy = vi.spyOn(sla, 'assertPolicyValid');
    const resolveSpy = vi.spyOn(sla, 'resolveSlaPolicy');
    const planSpy = vi.spyOn(sla, 'planEscalation');
    try {
      const result = observeSlaPolicyPublish(input);
      expect(result).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
      expect(publishSpy).toHaveBeenCalledTimes(1);
      expect(assertSpy).not.toHaveBeenCalled();
      expect(publishSpy.mock.results[0]?.value.policy).toBe(policy);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(planSpy).not.toHaveBeenCalled();
    } finally {
      publishSpy.mockRestore();
      assertSpy.mockRestore();
      resolveSpy.mockRestore();
      planSpy.mockRestore();
    }
  });

  it('does not mutate the request', () => {
    const chain = [
      { afterMinutes: 15, action: 'notify_owner' as const, target: 'synthetic-owner' },
      { afterMinutes: 15, action: 'page_oncall' as const, target: 'synthetic-rotation' },
    ];
    const policy = {
      policyId: 'synthetic-policy',
      version: 1,
      effectiveOn: '2026-01-01',
      memberTier: 'synthetic',
      hoursMode: 'after_hours' as const,
      firstResponseTargetMinutes: 15,
      nextResponseTargetMinutes: 30,
      resolutionTargetMinutes: null,
      escalationChain: chain,
      quietHoursExempt: false,
    };
    const input = {
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN,
      policy,
    };
    const before = JSON.stringify(input);
    const result = observeSlaPolicyPublish(input);
    policy.firstResponseTargetMinutes = 1;
    expect(result).toMatchObject({
      status: 'observed',
      configRef: CONFIG_REF,
      resolutionTargetMinutes: null,
    });
    expect(policy.escalationChain).toBe(chain);
    expect(JSON.parse(before).policy.firstResponseTargetMinutes).toBe(15);
    expect(JSON.parse(before).policy.escalationChain).toHaveLength(2);
  });

  it('refuses when a read throws and does not call the helper or copy the error', () => {
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const input = new Proxy(request(), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeSlaPolicyPublish(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-publish' });
      expect(publishSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      publishSpy.mockRestore();
    }
  });
});

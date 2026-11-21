import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  observeOnCallRotationPublish,
  type OnCallRotationPublishRequestV1,
} from './oncall-rotation-publish-observation.js';
import * as oncall from './oncall.js';

const WHEN = '2026-01-01T00:00:00Z';
const WHEN_MS = '2026-01-01T00:00:00.400Z';
const CONFIG_REF = 'oncall-rotation:synthetic-rotation:v1';
const LEAK = 'synthetic-publish-leak';

function request(
  rotationOverrides: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
): OnCallRotationPublishRequestV1 {
  return {
    tenantId: 'synthetic-tenant',
    actorRef: 'synthetic-actor',
    occurredAt: WHEN,
    rotation: {
      rotationId: 'synthetic-rotation',
      version: 1,
      effectiveOn: '2026-01-01',
      locationId: 'synthetic-location',
      coverageMode: 'business',
      serviceScopes: ['synthetic-scope'],
      memberOrder: [
        { memberRef: 'synthetic-member', serviceScopes: ['synthetic-scope'] },
      ],
      ...rotationOverrides,
    },
    ...top,
  };
}

describe('observeOnCallRotationPublish', () => {
  it('calls the real publish helper and does not copy its audit literals', () => {
    const source = readFileSync(
      new URL('./oncall-rotation-publish-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('publishOnCallRotationVersion');
    expect(source).not.toContain('oncall-rotation');
    expect(source).not.toContain('assertRotationValid');
    expect(source).not.toContain('resolveEffectiveRotation');
    expect(source).not.toContain('resolveOnCall');
    expect(source).not.toContain('publish-oncall-rotation');
    expect(source).not.toContain('config-change');
    expect(source).not.toContain('.sort');
    expect(source).not.toContain('Date.parse');
    expect(source).not.toContain('new Date');
  });

  it('observes the named publish and keeps the input rotation object', () => {
    const input = request();
    const rotation = input.rotation as oncall.OnCallRotation;
    const direct = oncall.publishOnCallRotationVersion({
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN,
      rotation,
    });
    const result = observeOnCallRotationPublish(input);
    expect(direct.rotation).toBe(rotation);
    expect(result).toEqual({
      status: 'observed',
      configRef: CONFIG_REF,
      stream: 'config-change',
      action: 'publish-oncall-rotation',
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN,
    });
    expect(result).toEqual({
      status: 'observed',
      configRef: direct.auditInput.detail.config_ref,
      stream: direct.auditInput.stream,
      action: direct.auditInput.action,
      tenantId: direct.auditInput.tenantId,
      actorRef: direct.auditInput.actorRef,
      occurredAt: direct.auditInput.occurredAt,
    });
    expect(Object.isFrozen(result)).toBe(true);
    if (result.status === 'observed') {
      expect(Object.keys(result).sort()).toEqual([
        'action',
        'actorRef',
        'configRef',
        'occurredAt',
        'status',
        'stream',
        'tenantId',
      ]);
    }
  });

  it('keeps the config ref for an empty member scope list, 24x7 cover, and a fractional instant', () => {
    const member = { memberRef: 'synthetic-member', serviceScopes: [] as string[] };
    const emptyScopes = request({ memberOrder: [member] });
    const emptyResult = observeOnCallRotationPublish(emptyScopes);
    const covered = observeOnCallRotationPublish(request({ coverageMode: '24x7' }));
    const fractional = observeOnCallRotationPublish(request({}, { occurredAt: WHEN_MS }));
    expect(emptyResult).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
    expect(covered).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
    expect(fractional).toEqual({
      status: 'observed',
      configRef: CONFIG_REF,
      stream: 'config-change',
      action: 'publish-oncall-rotation',
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN_MS,
    });
    const rotation = emptyScopes.rotation as { memberOrder: typeof member[] };
    expect(rotation.memberOrder[0]).toBe(member);
    expect(member.serviceScopes).toEqual([]);
  });

  it('refuses the producer failures without audit text or a partial input', () => {
    const cases = [
      request({
        coverageMode: '24x7',
        memberOrder: [{ memberRef: 'synthetic-member', serviceScopes: [] }],
      }),
      request({ version: 0 }),
      request({ serviceScopes: [] }),
      request({ memberOrder: [] }),
      request({}, { occurredAt: '2026-01-01' }),
    ];
    const messages = cases.map((input) => {
      const rotation = input.rotation as oncall.OnCallRotation;
      let message = '';
      try {
        oncall.publishOnCallRotationVersion({
          tenantId: 'synthetic-tenant',
          actorRef: 'synthetic-actor',
          occurredAt: String(input.occurredAt),
          rotation,
        });
      } catch (error) {
        expect(error).toBeInstanceOf(oncall.OnCallError);
        message = error instanceof oncall.OnCallError ? error.message : '';
      }
      expect(message.length).toBeGreaterThan(0);
      return message;
    });
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const onCallSpy = vi.spyOn(oncall, 'resolveOnCall');
    try {
      cases.forEach((input, index) => {
        publishSpy.mockClear();
        const result = observeOnCallRotationPublish(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-publish' });
        expect(Object.hasOwn(result, 'configRef')).toBe(false);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(publishSpy).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(messages[index] ?? '');
        expect(encoded).not.toContain('synthetic-rotation');
        expect(encoded).not.toContain(CONFIG_REF);
      });
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(onCallSpy).not.toHaveBeenCalled();
    } finally {
      publishSpy.mockRestore();
      resolveSpy.mockRestore();
      onCallSpy.mockRestore();
    }
  });

  it('refuses a bad tenant, actor, or effective day before the call', () => {
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    const assertSpy = vi.spyOn(oncall, 'assertRotationValid');
    const cases = [
      request({}, { tenantId: 'Synthetic-tenant' }),
      request({}, { tenantId: 'synthetic_tenant' }),
      request({}, { actorRef: 'Synthetic-actor' }),
      request({}, { actorRef: 'synthetic actor' }),
      request({ effectiveOn: '2026-1-01' }),
      request({ effectiveOn: '2026-01-01T00:00:00Z' }),
    ];
    try {
      for (const input of cases) {
        publishSpy.mockClear();
        assertSpy.mockClear();
        const result = observeOnCallRotationPublish(input);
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

  it('calls the publish helper once and does not call validity, resolve, or on-call lookup', () => {
    const input = request();
    const rotation = input.rotation as oncall.OnCallRotation;
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    const assertSpy = vi.spyOn(oncall, 'assertRotationValid');
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const onCallSpy = vi.spyOn(oncall, 'resolveOnCall');
    try {
      const result = observeOnCallRotationPublish(input);
      expect(result).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
      expect(publishSpy).toHaveBeenCalledTimes(1);
      expect(assertSpy).not.toHaveBeenCalled();
      expect(publishSpy.mock.results[0]?.value.rotation).toBe(rotation);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(onCallSpy).not.toHaveBeenCalled();
    } finally {
      publishSpy.mockRestore();
      assertSpy.mockRestore();
      resolveSpy.mockRestore();
      onCallSpy.mockRestore();
    }
  });

  it('does not mutate the request', () => {
    const member = { memberRef: 'synthetic-member', serviceScopes: ['synthetic-scope'] };
    const rotation = {
      rotationId: 'synthetic-rotation',
      version: 1,
      effectiveOn: '2026-01-01',
      locationId: 'synthetic-location',
      coverageMode: 'business' as const,
      serviceScopes: ['synthetic-scope'],
      memberOrder: [member],
    };
    const input = {
      tenantId: 'synthetic-tenant',
      actorRef: 'synthetic-actor',
      occurredAt: WHEN,
      rotation,
    };
    const before = JSON.stringify(input);
    const result = observeOnCallRotationPublish(input);
    member.serviceScopes = [];
    expect(result).toMatchObject({ status: 'observed', configRef: CONFIG_REF });
    expect(rotation.memberOrder[0]).toBe(member);
    expect(JSON.parse(before).rotation.memberOrder[0].serviceScopes).toEqual(['synthetic-scope']);
    expect(JSON.parse(before).rotation.serviceScopes).toEqual(['synthetic-scope']);
  });

  it('refuses when a read throws and does not call the helper or copy the error', () => {
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    const input = new Proxy(request(), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeOnCallRotationPublish(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-publish' });
      expect(publishSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      publishSpy.mockRestore();
    }
  });
});

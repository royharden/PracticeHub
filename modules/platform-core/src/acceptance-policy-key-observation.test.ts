import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  observeAcceptancePolicyKey,
  type AcceptancePolicyKeyRequestV1,
} from './acceptance-policy-key-observation.js';
import * as config from './config-registry.js';
import * as tenancy from './tenancy.js';

const NAMED = 'accepting-new-patients:payer=synthetic-payer:provider=synthetic-provider';
const LEAK = 'synthetic-policy-key-leak';

function request(
  payerId: unknown = 'synthetic-payer',
  providerId: unknown = 'synthetic-provider',
): AcceptancePolicyKeyRequestV1 {
  return { payerId, providerId };
}

describe('observeAcceptancePolicyKey', () => {
  it('calls the real key helper and does not copy its key format', () => {
    const source = readFileSync(
      new URL('./acceptance-policy-key-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('acceptancePolicyKey');
    expect(source).not.toContain('accepting-new-patients');
    expect(source).not.toContain('lookupAcceptingNewPatients');
    expect(source).not.toContain('resolveConfig');
    expect(source).not.toContain('assertTenancyId');
    expect(source).not.toContain('payer=');
    expect(source).not.toContain('provider=');
    expect(source).not.toContain('.sort');
    expect(source).not.toContain('Date.parse');
    expect(source).not.toContain('new Date');
  });

  it('observes the named pair and keeps the helper key', () => {
    const input = request();
    const direct = config.acceptancePolicyKey('synthetic-payer', 'synthetic-provider');
    const result = observeAcceptancePolicyKey(input);
    expect(direct).toBe(NAMED);
    expect(result).toEqual({ status: 'observed', key: direct });
    expect(result).toEqual({ status: 'observed', key: NAMED });
    expect(Object.isFrozen(result)).toBe(true);
    if (result.status === 'observed') {
      expect(Object.keys(result).sort()).toEqual(['key', 'status']);
    }
  });

  it('observes each exact wildcard pair', () => {
    expect(observeAcceptancePolicyKey(request('synthetic-payer', '*'))).toEqual({
      status: 'observed',
      key: 'accepting-new-patients:payer=synthetic-payer:provider=*',
    });
    expect(observeAcceptancePolicyKey(request('*', 'synthetic-provider'))).toEqual({
      status: 'observed',
      key: 'accepting-new-patients:payer=*:provider=synthetic-provider',
    });
    expect(observeAcceptancePolicyKey(request('*', '*'))).toEqual({
      status: 'observed',
      key: 'accepting-new-patients:payer=*:provider=*',
    });
  });

  it('refuses the producer failures without exception text', () => {
    const cases = [
      request('Synthetic', 'synthetic-provider'),
      request('', 'synthetic-provider'),
      request('synthetic_payer', 'synthetic-provider'),
      request('**', 'synthetic-provider'),
      request('synthetic-payer', 'Synthetic'),
      request('synthetic-payer', ''),
      request('synthetic-payer', 'synthetic_payer'),
      request('synthetic-payer', '**'),
    ];
    const messages = cases.map((input) => {
      let message = '';
      try {
        config.acceptancePolicyKey(String(input.payerId), String(input.providerId));
      } catch (error) {
        expect(error).toBeInstanceOf(tenancy.TenancyInvariantError);
        message = error instanceof tenancy.TenancyInvariantError ? error.message : '';
      }
      expect(message.length).toBeGreaterThan(0);
      return message;
    });
    const keySpy = vi.spyOn(config, 'acceptancePolicyKey');
    const lookupSpy = vi.spyOn(config, 'lookupAcceptingNewPatients');
    const resolveSpy = vi.spyOn(config, 'resolveConfig');
    try {
      cases.forEach((input, index) => {
        keySpy.mockClear();
        const result = observeAcceptancePolicyKey(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-policy-key' });
        expect(Object.hasOwn(result, 'key')).toBe(false);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(keySpy).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(messages[index] ?? '');
        expect(encoded).not.toContain('accepting-new-patients');
        expect(encoded).not.toContain('synthetic-payer');
      });
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
    } finally {
      keySpy.mockRestore();
      lookupSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  it('calls the key helper once and lets the producer assert each concrete id', () => {
    const keySpy = vi.spyOn(config, 'acceptancePolicyKey');
    const assertSpy = vi.spyOn(tenancy, 'assertTenancyId');
    const lookupSpy = vi.spyOn(config, 'lookupAcceptingNewPatients');
    const resolveSpy = vi.spyOn(config, 'resolveConfig');
    try {
      const result = observeAcceptancePolicyKey(request());
      expect(result).toEqual({ status: 'observed', key: NAMED });
      expect(keySpy).toHaveBeenCalledTimes(1);
      expect(keySpy.mock.results[0]?.value).toBe(NAMED);
      expect(assertSpy).toHaveBeenNthCalledWith(1, 'synthetic-payer', 'payerId');
      expect(assertSpy).toHaveBeenNthCalledWith(2, 'synthetic-provider', 'providerId');
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
      keySpy.mockClear();
      assertSpy.mockClear();
      const wild = observeAcceptancePolicyKey(request('*', '*'));
      expect(wild).toMatchObject({
        status: 'observed',
        key: 'accepting-new-patients:payer=*:provider=*',
      });
      expect(keySpy).toHaveBeenCalledTimes(1);
      expect(assertSpy).not.toHaveBeenCalled();
    } finally {
      keySpy.mockRestore();
      assertSpy.mockRestore();
      lookupSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  it('does not mutate the request', () => {
    const input = request();
    const before = JSON.stringify(input);
    const result = observeAcceptancePolicyKey(input);
    expect(result).toEqual({ status: 'observed', key: NAMED });
    expect(JSON.stringify(input)).toBe(before);
    expect(input.payerId).toBe('synthetic-payer');
    expect(input.providerId).toBe('synthetic-provider');
  });

  it('refuses when a read throws and does not call the helper or copy the error', () => {
    const keySpy = vi.spyOn(config, 'acceptancePolicyKey');
    const input = new Proxy(request(), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeAcceptancePolicyKey(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-policy-key' });
      expect(keySpy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      keySpy.mockRestore();
    }
  });
});

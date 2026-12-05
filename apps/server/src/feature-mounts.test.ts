import { describe, expect, it } from 'vitest';

import {
  checkFeatureMounts,
  createFeatureRouter,
  featureJson,
  featureMounts,
  isFeaturePage,
  type FeatureConnection,
  type FeatureContext,
  type FeatureMount,
} from './feature-mounts.js';

const origin = 'http://127.0.0.1:20031';
const context = { origin, now: () => '2026-12-05T10:00:00Z' } as FeatureContext;
const connection = { role: 'front-desk', session: { tenantId: 't' } } as FeatureConnection;

function mount(overrides: Partial<FeatureMount> = {}): FeatureMount {
  return {
    feature: 'schedule',
    label: 'Schedule',
    doors: ['front-desk'],
    prefix: '/api/schedule',
    page: 'schedule',
    handler: async () => async (request, who) =>
      featureJson({ path: new URL(request.url).pathname, role: who.role }),
    ...overrides,
  };
}

function router(connected: boolean, mounts = [mount()]) {
  return createFeatureRouter({
    mounts,
    context,
    connect: async () => (connected ? { connection, csrf: 'csrf-value' } : null),
  });
}

describe('feature mounts', () => {
  it('routes a listed prefix to its handler with the connection and leaves other paths', async () => {
    const handle = router(true);
    const response = await handle(new Request(origin + '/api/schedule/day'));
    expect(await response?.json()).toEqual({ path: '/api/schedule/day', role: 'front-desk' });
    expect(await handle(new Request(origin + '/api/schedules'))).toBeNull();
    expect(isFeaturePage([mount()], '/schedule/today')).toBe(true);
    expect(isFeaturePage([mount()], '/schedules')).toBe(false);
  });

  it('refuses a caller with no connection before the handler is loaded', async () => {
    let loaded = false;
    const handle = router(false, [
      mount({
        handler: async () => {
          loaded = true;
          return async () => featureJson({});
        },
      }),
    ]);
    expect((await handle(new Request(origin + '/api/schedule')))?.status).toBe(401);
    expect(loaded).toBe(false);
  });

  it('refuses a POST without the same origin and the CSRF value of the connection', async () => {
    const handle = router(true);
    const post = (headers: Record<string, string>) =>
      handle(new Request(origin + '/api/schedule/book', { method: 'POST', headers, body: '{}' }));
    expect((await post({ 'x-ph-csrf': 'csrf-value' }))?.status).toBe(403);
    expect((await post({ origin, 'x-ph-csrf': 'other' }))?.status).toBe(403);
    expect((await post({ origin, 'x-ph-csrf': 'csrf-value' }))?.status).toBe(200);
    const crossSite = new Request(origin + '/api/schedule', {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect((await handle(crossSite))?.status).toBe(403);
  });

  it('stops on an entry that takes an existing route or another entry’s page', () => {
    expect(() => checkFeatureMounts(featureMounts)).not.toThrow();
    expect(() => checkFeatureMounts([mount({ prefix: '/api/audit' })])).toThrow();
    expect(() => checkFeatureMounts([mount({ prefix: '/api/audit/log' })])).toThrow();
    expect(() =>
      checkFeatureMounts([mount(), mount({ feature: 'visit', prefix: '/api/visit' })]),
    ).toThrow();
  });
});

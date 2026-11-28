import { expect, it, vi } from 'vitest';

import { createAdminPort } from './admin-main.js';

const csrf = 'b'.repeat(64);
const transition = {
  tenantId: 'northwind-synthetic',
  moduleId: 'documents.intake',
  targetState: 'simulated',
  evidenceIds: ['receipt'],
  approvalIds: ['approval'],
};

function reply(status: number, body: unknown) {
  return vi.fn<typeof fetch>(async () => Response.json(body, { status }));
}

it('reads the snapshot from the admin path without sending the CSRF value', async () => {
  const request = reply(200, { tenantId: 'northwind-synthetic', modules: [] });
  const snapshot = await createAdminPort(csrf, request).loadSnapshot('northwind-synthetic');
  expect(snapshot).toEqual({ tenantId: 'northwind-synthetic', modules: [] });
  expect(request).toHaveBeenCalledTimes(1);
  const [path, init] = request.mock.calls[0] ?? [];
  expect(path).toBe('/api/activation-admin/snapshot');
  expect(JSON.stringify(init)).not.toContain(csrf);
});

it('fails the snapshot on any refusal, so the page never shows a made-up state', async () => {
  for (const status of [401, 404, 503]) {
    await expect(
      createAdminPort(csrf, reply(status, { error: 'x' })).loadSnapshot('northwind-synthetic'),
    ).rejects.toThrow('unavailable');
  }
});

it('posts the exact transition with the CSRF header and returns the decision', async () => {
  const request = reply(200, { status: 'accepted', reasons: [] });
  expect(await createAdminPort(csrf, request).requestTransition(transition)).toEqual({
    status: 'accepted',
    reasons: [],
  });
  const [path, init] = request.mock.calls[0] ?? [];
  expect(path).toBe('/api/activation-admin/transition');
  expect(init?.method).toBe('POST');
  expect(init?.headers).toEqual({
    'content-type': 'application/json',
    'x-activation-admin-csrf': csrf,
  });
  expect(JSON.parse(init?.body as string)).toEqual(transition);
});

it('returns a refused decision from a 403 that carries one', async () => {
  const request = reply(403, { status: 'refused', reasons: ['proof-revoked'] });
  expect(await createAdminPort(csrf, request).requestTransition(transition)).toEqual({
    status: 'refused',
    reasons: ['proof-revoked'],
  });
});

// what_bug_this_catches: a CSRF or origin refusal, or an outage, shown as a decision on the request.
it('treats every answer without a decision as unconfirmed', async () => {
  for (const [status, body] of [
    [403, { error: 'csrf-refused' }],
    [401, { error: 'admin-session-required' }],
    [503, { error: 'transition-unconfirmed' }],
    [200, { status: 'done', reasons: [] }],
    [200, { status: 'accepted' }],
    [500, { status: 'accepted', reasons: [] }],
  ] as const) {
    await expect(
      createAdminPort(csrf, reply(status, body)).requestTransition(transition),
    ).rejects.toThrow('could not be confirmed');
  }
});

import { afterEach, expect, it, vi } from 'vitest';

import { StaffApi, StaffApiError } from './api.js';

afterEach(() => vi.unstubAllGlobals());

it('uses same-origin cookie transport and only server-issued CSRF on changes', async () => {
  const transport = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: { mode: 'synthetic-simulated' },
          csrf: 'server-csrf',
        }),
      ),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'declined' })));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  await api.begin();
  const request = {
    requestId: 'retry',
    collectionConsent: false,
    contactEmail: 's@example.invalid',
    urgency: 'routine' as const,
    documentText: 'synthetic',
  };
  await api.submit(request);
  expect(transport.mock.calls[0]?.[0]).toBe('/api/session');
  const sent = transport.mock.calls[1]?.[1] as RequestInit;
  expect(sent.credentials).toBe('same-origin');
  expect(sent.redirect).toBe('error');
  expect(sent.headers).toEqual({
    'content-type': 'application/json',
    'x-staff-csrf': 'server-csrf',
  });
  expect(JSON.parse(sent.body as string)).toEqual(request);
});

it('preserves refusal as a rejected operation instead of a successful result', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'Consent refused.' } }), { status: 403 }),
    ),
  );
  await expect(new StaffApi().sign('document', 4)).rejects.toThrow('Consent refused.');
});

it('carries the server status and code on a stated refusal', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: 'invalid-request', message: 'Invalid intake fields.' } }),
          { status: 400 },
        ),
    ),
  );
  const refusal = await new StaffApi().document('document').catch((caught: unknown) => caught);
  expect(refusal).toBeInstanceOf(StaffApiError);
  expect(refusal).toMatchObject({
    message: 'Invalid intake fields.',
    status: 400,
    code: 'invalid-request',
  });
});

it('reports no code when a refusal body has no usable code', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 7, message: 'x' } }), { status: 500 }),
    ),
  );
  await expect(new StaffApi().document('document')).rejects.toMatchObject({
    status: 500,
    code: undefined,
  });
});

it('never presents an unparsable body or a network failure as a stated refusal', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('<html>', { status: 400 })),
  );
  const unparsable = await new StaffApi().document('document').catch((caught: unknown) => caught);
  expect(unparsable).toBeInstanceOf(Error);
  expect(unparsable).not.toBeInstanceOf(StaffApiError);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }),
  );
  const dropped = await new StaffApi().document('document').catch((caught: unknown) => caught);
  expect(dropped).not.toBeInstanceOf(StaffApiError);
});

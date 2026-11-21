import { afterEach, expect, it, vi } from 'vitest';

import { StaffApi, StaffApiError } from './api.js';

afterEach(() => vi.unstubAllGlobals());

const sessionStatus = {
  mode: 'synthetic-simulated',
  tenantId: 'synthetic-tenant',
  actorRef: 'synthetic-actor',
  identity: 'verified',
  persistence: { database: 'postgres', blobs: 'durable' },
} as const;

it('uses same-origin cookie transport and only server-issued CSRF on changes', async () => {
  const transport = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: sessionStatus,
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

const documentResult = {
  documentId: 'document',
  status: 'quarantined',
  version: 0,
  collectionConsent: 'granted',
  signatureMode: 'synthetic-simulator',
} as const;
const operations = [
  ['document', (api: StaffApi) => api.document('document')],
  ['file', (api: StaffApi) => api.file('document')],
  ['sign', (api: StaffApi) => api.sign('document', 0)],
  ['consent', (api: StaffApi) => api.consent('document', false)],
] as const;

// what_bug_this_catches: a fully shaped same-ID non-signed reply falsely confirmed simulated signing.
it.each(['quarantined', 'filed'] as const)(
  'keeps simulated signing unconfirmed when the reply is %s',
  async (status) => {
    const transport = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ...documentResult, status })),
    );
    vi.stubGlobal('fetch', transport);
    const caught: unknown = await new StaffApi()
      .sign('document', 7)
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(StaffApiError);
    expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]).toEqual([
      '/api/sign',
      {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-staff-csrf': '' },
        body: JSON.stringify({ documentId: 'document', expectedVersion: 7 }),
      },
    ]);
  },
);

// what_bug_this_catches: sign confirmation must preserve parsed object/extras, opaque IDs and finite versions.
it.each(['granted', 'declined'] as const)(
  'preserves signed responses and transport with %s collection consent',
  async (collectionConsent) => {
    for (const documentId of ['document', ' OPAQUE / ', '']) {
      for (const version of [-1, 0, 2.5, Number.MAX_VALUE]) {
        const result = {
          ...documentResult,
          documentId,
          status: 'signed',
          collectionConsent,
          version,
          extra: { untouched: true },
        };
        const response = new Response();
        vi.spyOn(response, 'json').mockResolvedValue(result);
        const transport = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ status: sessionStatus, csrf: 'server-csrf' })),
          )
          .mockResolvedValueOnce(response);
        vi.stubGlobal('fetch', transport);
        const api = new StaffApi();
        await api.begin();
        await expect(api.sign(documentId, 3.5)).resolves.toBe(result);
        expect(transport).toHaveBeenCalledTimes(2);
        expect(transport.mock.calls[1]).toEqual([
          '/api/sign',
          {
            method: 'POST',
            credentials: 'same-origin',
            redirect: 'error',
            cache: 'no-store',
            headers: { 'content-type': 'application/json', 'x-staff-csrf': 'server-csrf' },
            body: JSON.stringify({ documentId, expectedVersion: 3.5 }),
          },
        ]);
      }
    }
  },
);

// what_bug_this_catches: sign-only confirmation must not relabel stated refusal or unknown transport as success/retry.
it('preserves sign refusal details, JSON and network uncertainty without retry', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'refused', message: 'Sign refused.' } }), {
        status: 409,
      }),
    )
    .mockResolvedValueOnce(new Response('<html>'))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  const refusal: unknown = await api.sign('document', 4).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(StaffApiError);
  expect(refusal).toMatchObject({ status: 409, code: 'refused', message: 'Sign refused.' });
  expect(transport).toHaveBeenCalledTimes(1);
  const invalidJson: unknown = await api.sign('document', 4).catch((error: unknown) => error);
  expect(invalidJson).toBeInstanceOf(SyntaxError);
  expect(invalidJson).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(2);
  const network: unknown = await api.sign('document', 4).catch((error: unknown) => error);
  expect(network).toBeInstanceOf(TypeError);
  expect(network).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(3);
});

// what_bug_this_catches: valid-shaped success for B falsely confirmed a request for opaque ID A.
it.each(operations)(
  '%s rejects another document identity without a stated refusal or retry',
  async (name, invoke) => {
    for (const documentId of ['other-document', 'DOCUMENT', ' document', 'document ']) {
      const transport = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ...documentResult,
              documentId,
              status:
                name === 'sign' ? 'signed' : name === 'file' ? 'filed' : documentResult.status,
            }),
          ),
      );
      vi.stubGlobal('fetch', transport);
      const caught: unknown = await invoke(new StaffApi()).catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(StaffApiError);
      expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
      expect(transport).toHaveBeenCalledTimes(1);
    }
  },
);

// what_bug_this_catches: identity binding must not normalize or restrict matching opaque IDs.
it.each([' DOCUMENT ', 'not-a-uuid', ''])(
  'preserves the exact matching opaque document identity %j',
  async (documentId) => {
    const base = { ...documentResult, documentId };
    const transport = vi.fn<typeof fetch>(
      async (url) =>
        new Response(
          JSON.stringify({
            ...base,
            status: url === '/api/sign' ? 'signed' : url === '/api/file' ? 'filed' : base.status,
          }),
        ),
    );
    vi.stubGlobal('fetch', transport);
    const api = new StaffApi();
    for (const [name, invoke] of [
      ['document', () => api.document(documentId)],
      ['file', () => api.file(documentId)],
      ['consent', () => api.consent(documentId, true)],
      ['sign', () => api.sign(documentId, 0)],
    ] as const) {
      const result = {
        ...base,
        status: name === 'sign' ? 'signed' : name === 'file' ? 'filed' : base.status,
      };
      await expect(invoke()).resolves.toEqual(result);
      expect(JSON.parse(transport.mock.calls.at(-1)?.[1]?.body as string)).toMatchObject({
        documentId,
      });
    }
    expect(transport).toHaveBeenCalledTimes(4);
  },
);

// what_bug_this_catches: any document endpoint could expose malformed HTTP2xx as typed success.
it.each(operations)(
  '%s rejects malformed success without a stated refusal or retry',
  async (name, invoke) => {
    const validResult = {
      ...documentResult,
      status: name === 'sign' ? 'signed' : name === 'file' ? 'filed' : documentResult.status,
    };
    const bodies: unknown[] = [
      null,
      [],
      'document',
      7,
      true,
      {},
      { documentId: 'document' },
      ...Object.keys(validResult).map((key) =>
        Object.fromEntries(Object.entries(validResult).filter(([field]) => field !== key)),
      ),
      { ...validResult, documentId: 7 },
      { ...validResult, status: 'unknown' },
      { ...validResult, status: ['filed'] },
      { ...validResult, version: '0' },
      { ...validResult, version: null },
      { ...validResult, collectionConsent: true },
      { ...validResult, signatureMode: 'legal' },
      { error: { code: 'invalid-request', message: 'Nothing was recorded.' } },
    ];
    for (const body of bodies) {
      const transport = vi.fn(async () => new Response(JSON.stringify(body)));
      vi.stubGlobal('fetch', transport);
      const caught: unknown = await invoke(new StaffApi()).catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(StaffApiError);
      expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
      expect(transport).toHaveBeenCalledTimes(1);
    }
  },
);

// what_bug_this_catches: the shared guard must preserve every valid contract variant and transport.
it.each(operations)(
  '%s preserves valid document responses and mutation transport',
  async (name, invoke) => {
    const statuses =
      name === 'sign'
        ? (['signed'] as const)
        : name === 'file'
          ? (['filed'] as const)
          : (['quarantined', 'filed', 'signed'] as const);
    for (const status of statuses) {
      for (const collectionConsent of ['granted', 'declined'] as const) {
        const result = { ...documentResult, status, collectionConsent, version: 4 };
        const transport = vi
          .fn()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ status: sessionStatus, csrf: 'server-csrf' })),
          )
          .mockResolvedValueOnce(new Response(JSON.stringify(result)));
        vi.stubGlobal('fetch', transport);
        const api = new StaffApi();
        await api.begin();
        await expect(
          name === 'consent'
            ? api.consent('document', collectionConsent === 'granted')
            : invoke(api),
        ).resolves.toEqual(result);
        expect(transport).toHaveBeenCalledTimes(2);
        expect(transport.mock.calls[1]?.[0]).toBe(`/api/${name}`);
        expect(transport.mock.calls[1]?.[1]).toMatchObject({
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          headers: { 'content-type': 'application/json', 'x-staff-csrf': 'server-csrf' },
        });
      }
    }
  },
);

const auditRow = {
  auditId: 'opaque-id',
  action: 'arbitrary action',
  entryHash: 'opaque hash',
  decision: null,
  subjectRef: null,
};
const malformedAudits: [string, unknown][] = [
  ['null list', null],
  ['object instead of list', { length: 0 }],
  ['string instead of list', 'audit'],
  ['number instead of list', 7],
  ['boolean instead of list', false],
  ['null row', [null]],
  ['array row', [[]]],
  ['primitive row', ['record']],
  ...Object.keys(auditRow).map((key): [string, unknown] => [
    `missing ${key}`,
    [Object.fromEntries(Object.entries(auditRow).filter(([field]) => field !== key))],
  ]),
  ['numeric auditId', [{ ...auditRow, auditId: 7 }]],
  ['null action', [{ ...auditRow, action: null }]],
  ['object action', [{ ...auditRow, action: {} }]],
  ['null hash', [{ ...auditRow, entryHash: null }]],
  ['numeric decision', [{ ...auditRow, decision: 0 }]],
  ['object decision', [{ ...auditRow, decision: {} }]],
  ['boolean subjectRef', [{ ...auditRow, subjectRef: false }]],
  ['array subjectRef', [{ ...auditRow, subjectRef: [] }]],
  ['valid row followed by bad row', [auditRow, { ...auditRow, action: {} }]],
  [
    'misleading refusal in success',
    { error: { code: 'invalid-request', message: 'Nothing was recorded.' } },
  ],
];

// what_bug_this_catches: unchecked audit success could reach length/map/rendering with invalid list or row data.
it.each(malformedAudits)('keeps malformed audit readback unconfirmed: %s', async (_name, body) => {
  const transport = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body)));
  vi.stubGlobal('fetch', transport);
  const caught: unknown = await new StaffApi().audit().catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(StaffApiError);
  expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
  expect(transport).toHaveBeenCalledTimes(1);
});

// what_bug_this_catches: audit validation must not invent ID/hash policy or drop valid optional-null/extra fields.
it.each([
  ['empty list', []],
  ['nullable fields', [auditRow]],
  [
    'opaque and empty strings',
    [{ auditId: '', action: '', entryHash: 'not-a-hash', decision: '', subjectRef: '' }],
  ],
  [
    'normal and extra fields',
    [
      { ...auditRow, decision: 'Allowed', subjectRef: 'subject', extra: { untouched: true } },
      auditRow,
    ],
  ],
])('preserves valid audit data and read-only transport: %s', async (_name, body) => {
  const transport = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body)));
  vi.stubGlobal('fetch', transport);
  await expect(new StaffApi().audit()).resolves.toEqual(body);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0]?.[0]).toBe('/api/audit');
  const sent = transport.mock.calls[0]?.[1] as RequestInit;
  expect(sent).toEqual({
    method: 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: {},
  });
  expect(sent).not.toHaveProperty('body');
});

// what_bug_this_catches: malformed success must stay distinct from actual refusal and unknown transport outcomes.
it('preserves audit refusal status/code/message, JSON failures and network uncertainty without retry', async () => {
  const transport = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'refused', message: 'Audit refused.' } }), {
        status: 403,
      }),
    )
    .mockResolvedValueOnce(new Response('<html>', { status: 200 }))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  const refused: unknown = await api.audit().catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(StaffApiError);
  expect(refused).toMatchObject({ status: 403, code: 'refused', message: 'Audit refused.' });
  expect(transport).toHaveBeenCalledTimes(1);
  const invalidJson: unknown = await api.audit().catch((error: unknown) => error);
  expect(invalidJson).toBeInstanceOf(SyntaxError);
  expect(invalidJson).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(2);
  const dropped: unknown = await api.audit().catch((error: unknown) => error);
  expect(dropped).toBeInstanceOf(TypeError);
  expect(dropped).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(3);
});

const malformedSessions: [string, unknown][] = [
  ['null envelope', null],
  ['array envelope', []],
  ['string envelope', 'session'],
  ['number envelope', 7],
  ['boolean envelope', false],
  ['empty envelope', {}],
  ['missing status', { csrf: 'different-token' }],
  ['null status', { status: null, csrf: 'different-token' }],
  ['array status', { status: [], csrf: 'different-token' }],
  ['string status', { status: 'status', csrf: 'different-token' }],
  ['missing csrf', { status: sessionStatus }],
  ...[null, 7, false, {}, []].map((csrf): [string, unknown] => [
    `nonstring csrf ${JSON.stringify(csrf)}`,
    { status: sessionStatus, csrf },
  ]),
  ...Object.keys(sessionStatus).map((key): [string, unknown] => [
    `missing status ${key}`,
    {
      csrf: 'different-token',
      status: Object.fromEntries(Object.entries(sessionStatus).filter(([field]) => field !== key)),
    },
  ]),
  ...[
    { mode: 'production' },
    { mode: 7 },
    { tenantId: null },
    { tenantId: 7 },
    { actorRef: {} },
    { actorRef: false },
    { identity: 'authenticated' },
    { identity: true },
    { persistence: null },
    { persistence: [] },
    { persistence: 'durable' },
    { persistence: {} },
    { persistence: { blobs: 'durable' } },
    { persistence: { database: 'postgres' } },
    { persistence: { database: 'sqlite', blobs: 'durable' } },
    { persistence: { database: 'postgres', blobs: 'unknown' } },
    { persistence: { database: 7, blobs: 'durable' } },
    { persistence: { database: 'postgres', blobs: true } },
  ].map((status): [string, unknown] => [
    `invalid status ${JSON.stringify(status)}`,
    { status: { ...sessionStatus, ...status }, csrf: 'different-token' },
  ]),
];

// what_bug_this_catches: unchecked session success returned invalid typed status and replaced accepted CSRF.
it.each(malformedSessions)(
  'rejects malformed session success and preserves the last accepted token: %s',
  async (_name, body) => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: sessionStatus, csrf: 'prior-token' })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify(body)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'declined' })));
    vi.stubGlobal('fetch', transport);
    const api = new StaffApi();
    await api.begin();
    const caught: unknown = await api.begin().catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(StaffApiError);
    expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
    expect(transport).toHaveBeenCalledTimes(2);
    await api.submit({
      requestId: 'original',
      collectionConsent: false,
      contactEmail: 's@example.invalid',
      urgency: 'routine',
      documentText: 'synthetic',
    });
    expect(transport.mock.calls[2]?.[1]?.headers).toMatchObject({ 'x-staff-csrf': 'prior-token' });
    expect(transport).toHaveBeenCalledTimes(3);
  },
);

// what_bug_this_catches: a malformed reconnect corrupted CSRF; only explicit valid reconnect may replace it.
it('installs a new token only after a later explicit valid reconnect', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ status: sessionStatus, csrf: 'first-token' })),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ status: sessionStatus, csrf: { invalid: true } })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'declined' })))
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ status: sessionStatus, csrf: 'next-token' })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'declined' })));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  await api.begin();
  const caught: unknown = await api.begin().catch((error: unknown) => error);
  const request = {
    requestId: 'same',
    collectionConsent: false,
    contactEmail: 's@example.invalid',
    urgency: 'routine' as const,
    documentText: 'synthetic',
  };
  await api.submit(request);
  // Public mutation headers expose the prior token without inspecting private state.
  expect(transport.mock.calls[2]?.[1]?.headers).toMatchObject({ 'x-staff-csrf': 'first-token' });
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(3);
  await expect(api.begin()).resolves.toEqual(sessionStatus);
  await api.submit(request);
  expect(transport.mock.calls[4]?.[1]?.headers).toMatchObject({ 'x-staff-csrf': 'next-token' });
  expect(transport).toHaveBeenCalledTimes(5);
  for (const index of [0, 1, 3]) {
    expect(transport.mock.calls[index]?.[0]).toBe('/api/session');
    expect(transport.mock.calls[index]?.[1]).toEqual({
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: {},
    });
  }
  expect(JSON.parse(transport.mock.calls[4]?.[1]?.body as string)).toEqual(request);
});

// what_bug_this_catches: shape validation must preserve both identity/blob variants, opaque strings and extras.
it.each(['verified', 'withheld'] as const)(
  'preserves valid session variant %s',
  async (identity) => {
    for (const blobs of ['durable', 'volatile'] as const) {
      for (const opaque of ['', ' arbitrary token / tenant / actor ']) {
        const status = {
          ...sessionStatus,
          identity,
          tenantId: opaque,
          actorRef: opaque,
          persistence: { database: 'postgres', blobs, extra: 'retained' },
          extra: { retained: true },
        };
        const transport = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ status, csrf: opaque, extra: 'retained' })),
          )
          .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'declined' })));
        vi.stubGlobal('fetch', transport);
        const api = new StaffApi();
        await expect(api.begin()).resolves.toEqual(status);
        await api.submit({
          requestId: 'same',
          collectionConsent: false,
          contactEmail: 's@example.invalid',
          urgency: 'routine',
          documentText: 'synthetic',
        });
        expect(transport.mock.calls[1]?.[1]?.headers).toMatchObject({ 'x-staff-csrf': opaque });
        expect(transport).toHaveBeenCalledTimes(2);
      }
    }
  },
);

// what_bug_this_catches: session guards must preserve refusal details and unknown outcomes without token loss/retry.
it('preserves session refusal, JSON and network failures with the previous token', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ status: sessionStatus, csrf: 'prior-token' })),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'session-refused', message: 'Refused.' } }), {
        status: 403,
      }),
    )
    .mockResolvedValueOnce(new Response('<html>'))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'declined' })));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  await api.begin();
  const refusal: unknown = await api.begin().catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(StaffApiError);
  expect(refusal).toMatchObject({ status: 403, code: 'session-refused', message: 'Refused.' });
  expect(transport).toHaveBeenCalledTimes(2);
  const invalidJson: unknown = await api.begin().catch((error: unknown) => error);
  expect(invalidJson).toBeInstanceOf(SyntaxError);
  expect(invalidJson).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(3);
  const network: unknown = await api.begin().catch((error: unknown) => error);
  expect(network).toBeInstanceOf(TypeError);
  expect(network).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(4);
  await api.submit({
    requestId: 'same',
    collectionConsent: false,
    contactEmail: 's@example.invalid',
    urgency: 'routine',
    documentText: 'synthetic',
  });
  expect(transport.mock.calls[4]?.[1]?.headers).toMatchObject({ 'x-staff-csrf': 'prior-token' });
  expect(transport).toHaveBeenCalledTimes(5);
});

type QueueRow = Awaited<ReturnType<StaffApi['queue']>>[number];
const queueRow: QueueRow = {
  item: {
    workItemId: 'opaque-work-item',
    origin: 'admin',
    subjectRef: null,
    purpose: 'Synthetic queue boundary fixture',
    risk: 'routine',
    serviceTier: 'synthetic',
    slaPolicyId: 'synthetic-policy',
    policyVersion: 1,
    hasSla: true,
    status: 'open',
    priority: 'normal',
    ownerRef: 'synthetic-actor',
    poolId: null,
    watchers: ['synthetic-watcher'],
    escalated: false,
    openedAt: '2026-11-06T12:00:00Z',
    responseDueAt: '2026-11-06T13:00:00Z',
    firstOwnedAt: '2026-11-06T12:01:00Z',
    lastEventSeq: 2,
  },
  governingTimer: {
    timerType: 'first_response',
    startedAt: '2026-11-06T12:00:00Z',
    dueAt: '2026-11-06T13:00:00Z',
    pausedTotalSeconds: 0,
    state: 'running',
  },
  slaState: 'approaching',
  timeToBreachSeconds: 60,
};
const malformedQueues: [string, unknown][] = [
  ['null list', null],
  ['object list', { length: 0 }],
  ['string list', 'queue'],
  ['number list', 7],
  ['boolean list', false],
  ['null row', [null]],
  ['array row', [[]]],
  ['string row', ['row']],
  ['number row', [7]],
  ['boolean row', [false]],
  ['missing item', [{ slaState: 'none' }]],
  ...[null, [], 'item', 7, false].map((item): [string, unknown] => [
    `nonobject item ${JSON.stringify(item)}`,
    [{ ...queueRow, item }],
  ]),
  ['missing workItemId', [{ ...queueRow, item: { status: 'open' } }]],
  ['missing item status', [{ ...queueRow, item: { workItemId: 'opaque' } }]],
  ['missing slaState', [{ item: queueRow.item }]],
  ...[null, 7, false, {}, []].map((workItemId): [string, unknown] => [
    `nonstring workItemId ${JSON.stringify(workItemId)}`,
    [{ ...queueRow, item: { ...queueRow.item, workItemId } }],
  ]),
  ...[null, 7, false, {}, [], '', 'OPEN', 'closed'].map((status): [string, unknown] => [
    `invalid status ${JSON.stringify(status)}`,
    [{ ...queueRow, item: { ...queueRow.item, status } }],
  ]),
  ...[null, 7, false, {}, [], '', 'BREACHED', 'running'].map((slaState): [string, unknown] => [
    `invalid slaState ${JSON.stringify(slaState)}`,
    [{ ...queueRow, slaState }],
  ]),
  ['valid then invalid row', [queueRow, { ...queueRow, item: null }]],
  ['invalid then valid row', [{ ...queueRow, slaState: 'unknown' }, queueRow]],
];

// what_bug_this_catches: successful malformed queue data reached length/map and nested rendered fields.
it.each(malformedQueues)(
  'rejects the whole malformed queue without retry: %s',
  async (_name, body) => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(body)));
    vi.stubGlobal('fetch', transport);
    const caught: unknown = await new StaffApi().queue().catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(StaffApiError);
    expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[0]).toBe('/api/queue');
  },
);

// what_bug_this_catches: validation must not turn a real empty queue into an unknown result.
it('preserves an empty authoritative queue in one request', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('[]'));
  vi.stubGlobal('fetch', transport);
  await expect(new StaffApi().queue()).resolves.toEqual([]);
  expect(transport).toHaveBeenCalledTimes(1);
});

// what_bug_this_catches: guarding rendered fields must retain valid variants, opaque IDs, metadata and order.
it.each(['breached', 'escalated', 'approaching', 'none'] as const)(
  'preserves typed queue rows in their original order for SLA state %s',
  async (slaState) => {
    const body = (['unmatched', 'open', 'pending', 'snoozed', 'resolved', 'reopened'] as const).map(
      (status, index) => ({
        ...queueRow,
        item: {
          ...queueRow.item,
          workItemId: ['', ' opaque / ID ', 'not-a-uuid', 'z', 'a', 'duplicate'][index] ?? '',
          status,
          extra: { retained: true },
        },
        slaState,
        governingTimer: index % 2 === 0 ? queueRow.governingTimer : null,
        timeToBreachSeconds: index % 2 === 0 ? -42 : null,
        extra: ['retained', index],
      }),
    ) satisfies Awaited<ReturnType<StaffApi['queue']>>;
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(body)));
    vi.stubGlobal('fetch', transport);
    await expect(new StaffApi().queue()).resolves.toEqual(body);
    expect(transport).toHaveBeenCalledTimes(1);
  },
);

// what_bug_this_catches: the displayed projection boundary must not become a full WorkItem/timer schema.
it('forwards non-rendered queue metadata unchanged without adding domain validation', async () => {
  const body = [
    {
      item: { workItemId: 'opaque', status: 'open', extra: ['forwarded'] },
      slaState: 'none',
      governingTimer: { futureMetadata: true },
      timeToBreachSeconds: 'opaque forwarded metadata',
    },
  ];
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify(body)));
  vi.stubGlobal('fetch', transport);
  await expect(new StaffApi().queue()).resolves.toEqual(body);
  expect(transport).toHaveBeenCalledTimes(1);
});

// what_bug_this_catches: readonly queue transport must not acquire mutation headers/body after reconnect.
it('keeps queue a readonly GET without CSRF or body after a valid session', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ status: sessionStatus, csrf: 'token' })))
    .mockResolvedValueOnce(new Response(JSON.stringify([queueRow])));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  await api.begin();
  await expect(api.queue()).resolves.toEqual([queueRow]);
  expect(transport).toHaveBeenCalledTimes(2);
  expect(transport.mock.calls[1]).toEqual([
    '/api/queue',
    {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: {},
    },
  ]);
});

// what_bug_this_catches: successful-shape validation must preserve actual refusals and unknown transport outcomes.
it('preserves queue refusal details and network/unparsable uncertainty with one request per action', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'refused', message: 'Queue refused.' } }), {
        status: 403,
      }),
    )
    .mockResolvedValueOnce(new Response('<html>'))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  const refused: unknown = await api.queue().catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(StaffApiError);
  expect(refused).toMatchObject({ status: 403, code: 'refused', message: 'Queue refused.' });
  expect(transport).toHaveBeenCalledTimes(1);
  const invalidJson: unknown = await api.queue().catch((error: unknown) => error);
  expect(invalidJson).toBeInstanceOf(SyntaxError);
  expect(invalidJson).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(2);
  const dropped: unknown = await api.queue().catch((error: unknown) => error);
  expect(dropped).toBeInstanceOf(TypeError);
  expect(dropped).not.toBeInstanceOf(StaffApiError);
  expect(transport).toHaveBeenCalledTimes(3);
});

const consentCases = [false, true].flatMap((granted) =>
  (['quarantined', 'filed', 'signed'] as const).map((status) => ({ granted, status })),
);

// what_bug_this_catches: a same-ID success with the opposite decision falsely confirmed consent withdrawal/grant.
it.each(consentCases)(
  'keeps consent($granted) with an opposite decision unconfirmed for $status',
  async ({ granted, status }) => {
    const result = {
      ...documentResult,
      status,
      collectionConsent: granted ? 'declined' : 'granted',
    };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: sessionStatus, csrf: 'consent-csrf' })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify(result)));
    vi.stubGlobal('fetch', transport);
    const api = new StaffApi();
    await api.begin();
    const caught: unknown = await api.consent('document', granted).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(StaffApiError);
    expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]).toEqual([
      '/api/consent',
      {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-staff-csrf': 'consent-csrf' },
        body: JSON.stringify({ documentId: 'document', granted }),
      },
    ]);
  },
);

// what_bug_this_catches: decision binding must preserve matching consent results without ID/status restrictions or rewriting.
it.each(consentCases)(
  'preserves matching consent($granted) for $status and the original response object',
  async ({ granted, status }) => {
    for (const documentId of [' DOCUMENT ', 'not-a-uuid', '']) {
      const result = {
        ...documentResult,
        documentId,
        status,
        version: 9,
        collectionConsent: granted ? 'granted' : 'declined',
        extra: { retained: true },
      };
      const response = new Response(JSON.stringify(result));
      vi.spyOn(response, 'json').mockResolvedValue(result);
      const transport = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ status: sessionStatus, csrf: 'consent-csrf' })),
        )
        .mockResolvedValueOnce(response);
      vi.stubGlobal('fetch', transport);
      const api = new StaffApi();
      await api.begin();
      await expect(api.consent(documentId, granted)).resolves.toBe(result);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(transport.mock.calls[1]).toEqual([
        '/api/consent',
        {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          headers: { 'content-type': 'application/json', 'x-staff-csrf': 'consent-csrf' },
          body: JSON.stringify({ documentId, granted }),
        },
      ]);
    }
  },
);

// what_bug_this_catches: new decision checks must not reclassify actual refusals or retry an unknown mutation.
it.each([false, true])(
  'preserves refusal and transport uncertainty for consent(%s) without retry',
  async (granted) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'refused', message: 'Consent refused.' } }), {
          status: 403,
        }),
      )
      .mockResolvedValueOnce(new Response('<html>', { status: 200 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', transport);
    const api = new StaffApi();
    const refused: unknown = await api
      .consent('document', granted)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StaffApiError);
    expect(refused).toMatchObject({ status: 403, code: 'refused', message: 'Consent refused.' });
    expect(transport).toHaveBeenCalledTimes(1);
    const unparsable: unknown = await api
      .consent('document', granted)
      .catch((error: unknown) => error);
    expect(unparsable).toBeInstanceOf(SyntaxError);
    expect(unparsable).not.toBeInstanceOf(StaffApiError);
    expect(transport).toHaveBeenCalledTimes(2);
    const dropped: unknown = await api
      .consent('document', granted)
      .catch((error: unknown) => error);
    expect(dropped).toBeInstanceOf(TypeError);
    expect(dropped).not.toBeInstanceOf(StaffApiError);
    expect(transport).toHaveBeenCalledTimes(3);
  },
);

// what_bug_this_catches: a fully shaped same-ID non-filed reply falsely confirmed document filing.
it.each(['quarantined', 'signed'] as const)(
  'keeps filing unconfirmed when the reply is %s',
  async (status) => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: sessionStatus, csrf: 'file-csrf' })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...documentResult, status })));
    vi.stubGlobal('fetch', transport);
    const api = new StaffApi();
    await api.begin();
    const caught: unknown = await api.file('document').catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(StaffApiError);
    expect(caught).toMatchObject({ message: 'The operation could not be confirmed.' });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]).toEqual([
      '/api/file',
      {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-staff-csrf': 'file-csrf' },
        body: JSON.stringify({ documentId: 'document' }),
      },
    ]);
  },
);

// what_bug_this_catches: file confirmation must preserve the parsed object/extras, opaque IDs and transport.
it.each(['granted', 'declined'] as const)(
  'preserves filed responses and transport with %s collection consent',
  async (collectionConsent) => {
    for (const documentId of ['document', ' OPAQUE / ', '']) {
      const result = {
        ...documentResult,
        documentId,
        status: 'filed',
        collectionConsent,
        version: 3,
        extra: { untouched: true },
      };
      const response = new Response();
      vi.spyOn(response, 'json').mockResolvedValue(result);
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ status: sessionStatus, csrf: 'server-csrf' })),
        )
        .mockResolvedValueOnce(response);
      vi.stubGlobal('fetch', transport);
      const api = new StaffApi();
      await api.begin();
      await expect(api.file(documentId)).resolves.toBe(result);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(transport.mock.calls[1]).toEqual([
        '/api/file',
        {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          headers: { 'content-type': 'application/json', 'x-staff-csrf': 'server-csrf' },
          body: JSON.stringify({ documentId }),
        },
      ]);
    }
  },
);

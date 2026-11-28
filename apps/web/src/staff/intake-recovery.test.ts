import { afterEach, describe, expect, it, vi } from 'vitest';

import { StaffApi, StaffApiError } from './api.js';
import type { StaffDocumentResult, StaffIntakeRequest } from './api.js';
import {
  initialRecovery,
  intakeRequest,
  mayReset,
  nextStep,
  outcomeMessage,
  readbackFailureMessage,
  recoveryReducer,
  resolveIntake,
  warnBeforeLeaving,
} from './intake-recovery.js';
import type { IntakeOutcome, IntakePort, IntakeRecovery } from './intake-recovery.js';

const fields = {
  collectionConsent: true,
  contactEmail: 'synthetic@example.invalid',
  urgency: 'routine' as const,
  documentText: 'synthetic',
};
const selected: StaffDocumentResult = {
  documentId: 'document-1',
  status: 'quarantined',
  version: 0,
  collectionConsent: 'granted',
  signatureMode: 'synthetic-simulator',
};
const refused = (code: string, status: number) => new StaffApiError(`${code} text`, status, code);

/** Idempotent like the real submit seam: one commit per identity, changed payload refused. */
function committingServer() {
  const commits = new Map<string, string>();
  const server = {
    commits,
    dropNextResponse: false,
    dropNextDocument: false,
    submit: vi.fn(async (request: StaffIntakeRequest) => {
      const body = JSON.stringify(request);
      if ((commits.get(request.requestId) ?? body) !== body) throw refused('refused', 403);
      commits.set(request.requestId, body);
      if (server.dropNextResponse) {
        server.dropNextResponse = false;
        throw new TypeError('Failed to fetch');
      }
      return { outcome: 'submitted' as const, documentId: selected.documentId };
    }),
    document: vi.fn(async () => {
      if (server.dropNextDocument) {
        server.dropNextDocument = false;
        throw refused('dependency-unavailable', 503);
      }
      return selected;
    }),
  };
  return server;
}

function failingPort(failure: unknown): IntakePort {
  return {
    submit: async () => {
      throw failure;
    },
    document: async () => selected,
  };
}

/** The component's settle(): one authoritative attempt reduced into the recovery state. */
async function settle(state: IntakeRecovery, port: IntakePort, request: StaffIntakeRequest) {
  const outcome = await resolveIntake(port, request);
  return {
    outcome,
    state: recoveryReducer(state, { type: 'outcome', request, outcome, freshRequestId: 'fresh' }),
  };
}

const refresh = (state: IntakeRecovery) => recoveryReducer(state, { type: 'readback-confirmed' });
const reset = (state: IntakeRecovery) =>
  recoveryReducer(state, { type: 'reset', freshRequestId: 'after-reset' });

async function strandedIntake(collectionConsent = fields.collectionConsent) {
  const server = committingServer();
  server.dropNextResponse = true;
  const start = initialRecovery('first');
  const request = intakeRequest(start, { ...fields, collectionConsent });
  const { state } = await settle(start, server, request);
  return { server, state, request };
}

// what_bug_this_catches: a reload dropped a pending intake with no warning.
it('asks before leaving, and stops asking once released', () => {
  const target = new EventTarget();
  const leave = () => {
    const event = new Event('beforeunload', { cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const release = warnBeforeLeaving(target);
  expect(leave()).toBe(true);
  release();
  expect(leave()).toBe(false);
});

// what_bug_this_catches: a failed readback replaced the warning that a record may exist.
it('keeps the outcome warning when the readback after it fails', () => {
  const message = readbackFailureMessage({ kind: 'held', message: 'Refused.' });
  expect(message).toContain('A record may already exist');
  expect(message).toContain('could not be refreshed');
});

// what_bug_this_catches: a session-level refusal retired an intake that was never attempted.
it('keeps an intake pending on a session-level refusal', async () => {
  const outcome = await resolveIntake(
    {
      submit: vi.fn(() =>
        Promise.reject(new StaffApiError('The staff session was refused.', 403, 'session-refused')),
      ),
      document: vi.fn(),
    },
    {
      requestId: 'request-1',
      collectionConsent: true,
      contactEmail: 'synthetic@example.invalid',
      urgency: 'routine',
      documentText: 'patient-name: synthetic',
    },
  );
  expect(outcome).toEqual({ kind: 'unconfirmed', message: 'The staff session was refused.' });
});

describe('committed intake whose response was lost', () => {
  it('Refresh and Reconnect leave reset blocked and create no second request identity', async () => {
    const { server, state, request } = await strandedIntake();
    expect(server.commits.size).toBe(1);
    expect(state).toEqual({ requestId: 'first', pending: request, uncertain: true });
    // Both controls dispatch this same event after their unrelated readbacks.
    const afterReadbacks = refresh(refresh(state));
    expect(afterReadbacks).toEqual(state);
    expect(mayReset(afterReadbacks)).toBe(false);
    expect(reset(afterReadbacks)).toEqual(state);
    expect(server.submit).toHaveBeenCalledTimes(1);
  });

  it('same-identity recovery resolves it and only then allows reset', async () => {
    const { server, state, request } = await strandedIntake();
    const recovered = await settle(state, server, state.pending as StaffIntakeRequest);
    expect(recovered.outcome).toEqual({ kind: 'submitted', document: selected });
    expect(server.submit).toHaveBeenCalledTimes(2);
    expect(server.submit.mock.calls[1]?.[0]).toEqual(request);
    expect(server.commits.size).toBe(1);
    expect(recovered.state).toEqual({ requestId: 'first', pending: undefined, uncertain: false });
    expect(mayReset(recovered.state)).toBe(true);
    expect(reset(recovered.state)).toEqual(initialRecovery('after-reset'));
  });

  it('recovers when the commit succeeded but the document read failed', async () => {
    const server = committingServer();
    server.dropNextDocument = true;
    const start = initialRecovery('first');
    const first = await settle(start, server, intakeRequest(start, fields));
    expect(first.outcome.kind).toBe('unconfirmed');
    expect(mayReset(first.state)).toBe(false);
    const second = await settle(first.state, server, first.state.pending as StaffIntakeRequest);
    expect(second.outcome).toEqual({ kind: 'submitted', document: selected });
    expect(server.commits.size).toBe(1);
  });

  it('recovery sends the retained payload even if the form values changed', async () => {
    const { server, state, request } = await strandedIntake();
    const changed = { ...fields, documentText: 'edited', collectionConsent: false };
    const resend = intakeRequest(state, changed);
    expect(resend).toBe(request);
    await settle(state, server, resend);
    expect(server.submit.mock.calls.at(-1)?.[0]).toEqual(request);
    expect(server.commits.get('first')).toBe(JSON.stringify(request));
  });
});

describe('recovery outcomes', () => {
  it.each<[string, unknown]>([
    ['503 dependency-unavailable', refused('dependency-unavailable', 503)],
    ['401 unauthorized', refused('unauthorized', 401)],
    ['403 csrf-refused', refused('csrf-refused', 403)],
    ['403 origin-refused', refused('origin-refused', 403)],
    ['refusal without a code', new StaffApiError('x', 500, undefined)],
    ['network failure', new TypeError('Failed to fetch')],
    ['unparsable body', new SyntaxError('Unexpected token')],
  ])('%s keeps the intake blocked with its identity and payload', async (_name, failure) => {
    const { state, request } = await strandedIntake();
    const failed = await settle(state, failingPort(failure), request);
    expect(failed.outcome.kind).toBe('unconfirmed');
    expect(failed.state).toEqual(state);
    expect(mayReset(failed.state)).toBe(false);
  });

  it('an unconfirming success body keeps the intake blocked', async () => {
    const { state, request } = await strandedIntake();
    for (const body of [{ outcome: 'submitted' as const }, null]) {
      const port: IntakePort = {
        submit: async () => body as NonNullable<typeof body>,
        document: async () => selected,
      };
      expect((await settle(state, port, request)).state).toEqual(state);
    }
  });

  it.each([
    ['invalid-request', 400],
    ['invalid-request', 415],
    ['too-large', 413],
  ])('%s %i proves nothing committed and retires the identity', async (code, status) => {
    const { state, request } = await strandedIntake();
    const { outcome, state: next } = await settle(
      state,
      failingPort(refused(code, status)),
      request,
    );
    expect(outcome.kind).toBe('rejected');
    expect(next).toEqual(initialRecovery('fresh'));
    expect(outcomeMessage(outcome)).toContain(`${code} text`);
    expect(outcomeMessage(outcome)).toContain('Nothing was recorded');
  });

  it.each([
    ['refused', 403],
    ['not-found', 404],
  ])('%s %i ends retries without claiming nothing committed', async (code, status) => {
    const { state, request } = await strandedIntake();
    const { outcome, state: next } = await settle(
      state,
      failingPort(refused(code, status)),
      request,
    );
    expect(outcome.kind).toBe('held');
    expect(next).toEqual(initialRecovery('fresh'));
    expect(outcomeMessage(outcome)).toContain(`${code} text`);
    expect(outcomeMessage(outcome)).toContain('A record may already exist');
    expect(outcomeMessage(outcome)).not.toContain('Nothing was recorded');
  });

  // what_bug_this_catches: a denied submit stayed pending, and Recover was denied each time.
  it('a capability-denied submit ends the attempt and offers no Recover', async () => {
    const message = 'The operation was refused by the workflow safeguards.';
    const start = initialRecovery('first');
    const { outcome, state } = await settle(
      start,
      failingPort(new StaffApiError(message, 403, 'refused')),
      intakeRequest(start, fields),
    );
    expect(outcome).toEqual({ kind: 'held', message });
    expect(state).toEqual(initialRecovery('fresh'));
    expect(state.pending).toBeUndefined();
    expect(nextStep(state)).toBe('');
    expect(mayReset(state)).toBe(true);
    expect(outcomeMessage(outcome)).toContain('A record may already exist');
    expect(outcomeMessage(outcome)).not.toContain('Recover');
  });

  // A real server declines only a request whose own collection consent is false.
  it('declined is authoritative, resolves it and retires the identity', async () => {
    const { state, request } = await strandedIntake(false);
    const port: IntakePort = {
      submit: async () => ({ outcome: 'declined' }),
      document: vi.fn(),
    };
    const { outcome, state: next } = await settle(state, port, request);
    expect(outcome).toEqual({ kind: 'declined' });
    expect(port.document).not.toHaveBeenCalled();
    expect(next).toEqual(initialRecovery('fresh'));
    expect(intakeRequest(next, { ...fields, documentText: 'second' }).requestId).toBe('fresh');
  });

  // what_bug_this_catches: a declined body for a consented request retired a committed intake's
  // identity and said it was not submitted, so the next submit could duplicate it.
  it.each([
    ['a stranded, committed', true],
    ['a first-attempt', false],
  ])(
    'declined for %s consented request stays unconfirmed and keeps its identity',
    async (_name, stranded) => {
      const start = initialRecovery('first');
      const { state, request } = stranded
        ? await strandedIntake()
        : { state: start, request: intakeRequest(start, fields) };
      expect(request.collectionConsent).toBe(true);
      const port: IntakePort = {
        submit: async () => ({ outcome: 'declined' }),
        document: vi.fn(),
      };
      const { outcome, state: next } = await settle(state, port, request);
      expect(outcome).toEqual({
        kind: 'unconfirmed',
        message: 'Intake response did not confirm a document.',
      });
      expect(outcomeMessage(outcome)).not.toContain('Intake was not submitted');
      expect(port.document).not.toHaveBeenCalled();
      expect(next).toEqual({ requestId: 'first', pending: request, uncertain: true });
      expect(mayReset(next)).toBe(false);
      expect(intakeRequest(next, { ...fields, documentText: 'second' })).toBe(request);
    },
  );

  it('a first-attempt definite refusal never becomes uncertain', async () => {
    const start = initialRecovery('first');
    const { state } = await settle(
      start,
      failingPort(refused('invalid-request', 400)),
      intakeRequest(start, fields),
    );
    expect(state).toEqual(initialRecovery('fresh'));
  });
});

describe('uncertainty without a pending intake', () => {
  it('blocks reset until an authoritative readback confirms', () => {
    const failed = recoveryReducer(initialRecovery('first'), { type: 'failed' });
    expect(mayReset(failed)).toBe(false);
    expect(reset(failed)).toBe(failed);
    expect(refresh(failed)).toEqual(initialRecovery('first'));
  });

  it('a failed readback keeps a pending intake pending', async () => {
    const { state, request } = await strandedIntake();
    expect(recoveryReducer(state, { type: 'failed' }).pending).toBe(request);
  });
});

describe('next step', () => {
  it('always tells a blocked operator what to do', async () => {
    const { state } = await strandedIntake();
    expect(nextStep(state)).toContain('Select Recover intake');
    expect(nextStep(recoveryReducer(initialRecovery('first'), { type: 'failed' }))).toBe(
      'Refresh authoritative records before another change.',
    );
    expect(nextStep(initialRecovery('first'))).toBe('');
  });

  it('keeps the exact messages the served journey asserts', () => {
    const outcomes: [IntakeOutcome, string][] = [
      [{ kind: 'declined' }, 'Collection consent declined. Intake was not submitted.'],
      [
        { kind: 'submitted', document: selected },
        'Intake submitted. Review the document before filing.',
      ],
    ];
    for (const [outcome, message] of outcomes) expect(outcomeMessage(outcome)).toBe(message);
  });
});

// what_bug_this_catches: HTTP200 malformed document JSON falsely confirmed a submitted intake.
afterEach(() => vi.unstubAllGlobals());
it.each([
  ['null', null],
  ['array', []],
  ['partial', { documentId: selected.documentId }],
  ['wrong version type', { ...selected, version: '0' }],
])(
  'keeps malformed successful document readback pending without retry or a new identity: %s',
  async (_name, body) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ outcome: 'submitted', documentId: selected.documentId })),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify(body)));
    vi.stubGlobal('fetch', transport);
    const start = initialRecovery('first');
    const request = intakeRequest(start, fields);
    const { outcome, state } = await settle(start, new StaffApi(), request);
    expect(outcome.kind).toBe('unconfirmed');
    expect(outcomeMessage(outcome)).not.toContain('Nothing was recorded');
    expect(state).toEqual({ requestId: 'first', pending: request, uncertain: true });
    expect(reset(state)).toEqual(state);
    expect(intakeRequest(state, { ...fields, documentText: 'edited' })).toBe(request);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls.map((call) => call[0])).toEqual(['/api/intake', '/api/document']);
  },
);
// what_bug_this_catches: guarding malformed bodies must still confirm a valid authoritative readback.
it('confirms valid intake document through the actual API without retry', async () => {
  const transport = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ outcome: 'submitted', documentId: selected.documentId })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify(selected)));
  vi.stubGlobal('fetch', transport);
  const start = initialRecovery('first');
  const { outcome, state } = await settle(start, new StaffApi(), intakeRequest(start, fields));
  expect(outcome).toEqual({ kind: 'submitted', document: selected });
  expect(state).toEqual(start);
  expect(transport).toHaveBeenCalledTimes(2);
});

// what_bug_this_catches: the actual API passed an unpaired declined body through as authoritative.
it.each([
  [true, 'unconfirmed'],
  [false, 'declined'],
])(
  'through the actual API, declined for collectionConsent=%s is %s',
  async (collectionConsent, kind) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'declined' })));
    vi.stubGlobal('fetch', transport);
    const start = initialRecovery('first');
    const request = intakeRequest(start, { ...fields, collectionConsent });
    const { outcome, state } = await settle(start, new StaffApi(), request);
    expect(outcome.kind).toBe(kind);
    expect(state).toEqual(
      collectionConsent
        ? { requestId: 'first', pending: request, uncertain: true }
        : initialRecovery('fresh'),
    );
    expect(transport).toHaveBeenCalledTimes(1);
  },
);

// what_bug_this_catches: a valid B readback falsely selected B and released intake A's pending identity.
it('retains intake A after a mismatched document and recovers only on explicit same-identity Recover', async () => {
  const transport = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ outcome: 'submitted', documentId: selected.documentId })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ ...selected, documentId: 'document-B' })));
  vi.stubGlobal('fetch', transport);
  const api = new StaffApi();
  const start = initialRecovery('first');
  const request = intakeRequest(start, fields);
  const first = await settle(start, api, request);
  expect(first.outcome).toEqual({
    kind: 'unconfirmed',
    message: 'The operation could not be confirmed.',
  });
  expect(outcomeMessage(first.outcome)).not.toContain('Nothing was recorded');
  expect(first.state).toEqual({ requestId: 'first', pending: request, uncertain: true });
  expect(first.state.pending).toBe(request);
  expect(mayReset(first.state)).toBe(false);
  expect(reset(first.state)).toEqual(first.state);
  expect(refresh(first.state)).toEqual(first.state);
  expect(transport).toHaveBeenCalledTimes(2);
  expect(JSON.parse(transport.mock.calls[1]?.[1]?.body as string)).toEqual({
    documentId: selected.documentId,
  });

  // The explicit Recover action reuses the retained request despite edited form fields.
  transport
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ outcome: 'submitted', documentId: selected.documentId })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify(selected)));
  const retained = intakeRequest(first.state, { ...fields, documentText: 'edited' });
  expect(retained).toBe(request);
  const recovered = await settle(first.state, api, retained);
  expect(recovered.outcome).toEqual({ kind: 'submitted', document: selected });
  expect(recovered.state).toEqual(start);
  expect(mayReset(recovered.state)).toBe(true);
  expect(transport).toHaveBeenCalledTimes(4);
  expect(transport.mock.calls.map((call) => call[0])).toEqual([
    '/api/intake',
    '/api/document',
    '/api/intake',
    '/api/document',
  ]);
  expect(JSON.parse(transport.mock.calls[0]?.[1]?.body as string)).toEqual(request);
  expect(JSON.parse(transport.mock.calls[2]?.[1]?.body as string)).toEqual(request);
  expect(JSON.parse(transport.mock.calls[3]?.[1]?.body as string)).toEqual({
    documentId: selected.documentId,
  });
});

describe('refusal code and HTTP status through the actual API', () => {
  // what_bug_this_catches: a wrong-status refusal retired a stranded request on the code alone.
  const inconsistentPairs = [
    ...[400, 415, 403, 404, 401, 500, 503].map((status) => ['too-large', status] as const),
    ...[413, 403, 404, 401, 500, 503].map((status) => ['invalid-request', status] as const),
    ...[400, 415, 413, 404, 401, 500, 503].map((status) => ['refused', status] as const),
    ...[400, 415, 413, 403, 401, 500, 503].map((status) => ['not-found', status] as const),
  ];

  async function strandedThroughApi() {
    const transport = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', transport);
    const api = new StaffApi();
    const start = initialRecovery('first');
    const request = intakeRequest(start, fields);
    const first = await settle(start, api, request);
    expect(first.outcome.kind).toBe('unconfirmed');
    expect(first.state.pending).toBe(request);
    return { transport, api, start, request, state: first.state };
  }

  it.each(inconsistentPairs)(
    '%s/%i retains the pending payload and only recovers on explicit same-identity Recover',
    async (code, status) => {
      const { transport, api, start, request, state } = await strandedThroughApi();
      transport.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code, message: 'Inconsistent refusal.' } }), {
          status,
        }),
      );
      const retained = intakeRequest(state, { ...fields, documentText: 'edited' });
      expect(retained).toBe(request);
      const next = await settle(state, api, retained);
      expect(next.outcome.kind).toBe('unconfirmed');
      expect(outcomeMessage(next.outcome)).not.toContain('Nothing was recorded');
      expect(next.state).toEqual(state);
      expect(next.state.pending).toBe(request);
      expect(next.state.requestId).toBe('first');
      expect(next.state.uncertain).toBe(true);
      expect(mayReset(next.state)).toBe(false);
      expect(reset(next.state)).toBe(next.state);
      expect(refresh(next.state)).toEqual(next.state);
      expect(intakeRequest(next.state, { ...fields, collectionConsent: false })).toBe(request);
      expect(nextStep(next.state)).toContain('Select Recover intake');
      expect(transport).toHaveBeenCalledTimes(2);
      expect(transport.mock.calls.map((call) => call[0])).toEqual(['/api/intake', '/api/intake']);
      for (const call of transport.mock.calls) {
        expect(JSON.parse((call[1] as RequestInit).body as string)).toEqual(request);
      }

      // No retry happens until this explicit Recover action; the original identity is reused.
      transport
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ outcome: 'submitted', documentId: selected.documentId })),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify(selected)));
      const recovered = await settle(next.state, api, intakeRequest(next.state, fields));
      expect(recovered.outcome).toEqual({ kind: 'submitted', document: selected });
      expect(recovered.state).toEqual(start);
      expect(mayReset(recovered.state)).toBe(true);
      expect(transport).toHaveBeenCalledTimes(4);
      expect(transport.mock.calls.map((call) => call[0])).toEqual([
        '/api/intake',
        '/api/intake',
        '/api/intake',
        '/api/document',
      ]);
      expect(JSON.parse((transport.mock.calls[2]?.[1] as RequestInit).body as string)).toEqual(
        request,
      );
    },
  );

  // what_bug_this_catches: requiring a matching status must preserve all five real refusal pairs.
  it.each([
    ['invalid-request', 400, 'rejected'],
    ['invalid-request', 415, 'rejected'],
    ['too-large', 413, 'rejected'],
    ['refused', 403, 'held'],
    ['not-found', 404, 'held'],
  ] as const)('%s/%i remains %s and retires the pending identity', async (code, status, kind) => {
    const { transport, api, request, state } = await strandedThroughApi();
    transport.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code, message: 'Contract refusal.' } }), { status }),
    );
    const next = await settle(state, api, request);
    expect(next.outcome).toEqual({ kind, message: 'Contract refusal.' });
    expect(next.state).toEqual(initialRecovery('fresh'));
    expect(mayReset(next.state)).toBe(true);
    expect(nextStep(next.state)).toBe('');
    const message = outcomeMessage(next.outcome);
    expect(message).toContain('Contract refusal.');
    if (kind === 'rejected') {
      expect(message).toContain('Nothing was recorded');
      expect(message).not.toContain('A record may already exist');
    } else {
      expect(message).toContain('A record may already exist');
      expect(message).not.toContain('Nothing was recorded');
    }
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls.map((call) => call[0])).toEqual(['/api/intake', '/api/intake']);
  });
});

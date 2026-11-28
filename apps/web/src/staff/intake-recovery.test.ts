import { describe, expect, it, vi } from 'vitest';

import { StaffApiError } from './api.js';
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

async function strandedIntake() {
  const server = committingServer();
  server.dropNextResponse = true;
  const start = initialRecovery('first');
  const request = intakeRequest(start, fields);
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

  it('declined is authoritative, resolves it and retires the identity', async () => {
    const { state, request } = await strandedIntake();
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

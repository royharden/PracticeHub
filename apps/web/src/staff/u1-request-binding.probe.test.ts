import { afterEach, expect, it, vi } from 'vitest';
import { StaffApi } from './api.js';
import { initialRecovery, outcomeMessage, recoveryReducer, resolveIntake } from './intake-recovery.js';

const request = {
  requestId: 'synthetic-a', collectionConsent: true,
  contactEmail: 'synthetic@example.invalid', urgency: 'routine' as const,
  documentText: 'patient-name: Synthetic A',
};
const a = `document-${'a'.repeat(24)}`;
const b = `document-${'b'.repeat(24)}`;
const document = (documentId: string) => ({
  documentId, status: 'quarantined', version: 0,
  collectionConsent: 'granted', signatureMode: 'synthetic-simulator',
});
afterEach(() => vi.unstubAllGlobals());

// what_bug_this_catches: conflating a substituted submit response with a reachable server defect.
it('documents simulated substitution acceptance without claiming server reachability', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'submitted', documentId: b })))
    .mockResolvedValueOnce(new Response(JSON.stringify(document(b))));
  vi.stubGlobal('fetch', fetch);
  const outcome = await resolveIntake(new StaffApi(), request);
  expect(outcome).toEqual({ kind: 'submitted', document: document(b) });
  expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual(request);
  expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual({ documentId: b });
  expect(outcomeMessage(outcome)).toBe('Intake submitted. Review the document before filing.');
  expect(recoveryReducer(initialRecovery(request.requestId), {
    type: 'outcome', request, outcome, freshRequestId: 'synthetic-next',
  })).toEqual({ requestId: request.requestId, pending: undefined, uncertain: false });
});

// what_bug_this_catches: a document readback differing from the submit ID releases pending identity.
it('refuses a readback ID different from the submitted response ID', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'submitted', documentId: a })))
    .mockResolvedValueOnce(new Response(JSON.stringify(document(b)))));
  const outcome = await resolveIntake(new StaffApi(), request);
  expect(outcome.kind).toBe('unconfirmed');
  expect(recoveryReducer(initialRecovery(request.requestId), {
    type: 'outcome', request, outcome, freshRequestId: 'synthetic-next',
  })).toEqual({ requestId: request.requestId, pending: request, uncertain: true });
});

// what_bug_this_catches: the refusal control alone could mask a broken normal success path.
it('confirms a coherent submit and readback pair', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'submitted', documentId: a })))
    .mockResolvedValueOnce(new Response(JSON.stringify(document(a)))));
  expect(await resolveIntake(new StaffApi(), request)).toEqual({ kind: 'submitted', document: document(a) });
});

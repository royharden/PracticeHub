import { useEffect, useReducer, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

import { mountActivationConsole } from '../activation-console/index.js';
import type {
  ActivationConsolePortV1,
  ActivationConsoleSnapshotV1,
} from '../activation-console/index.js';
import { StaffApi } from './api.js';
import type {
  Audit,
  Queue,
  StaffDocumentResult,
  StaffIntakeRequest,
  StaffJourneyStatus,
} from './api.js';
import {
  initialRecovery,
  intakeRequest,
  mayReset,
  nextStep,
  outcomeMessage,
  readbackFailureMessage,
  recoveryReducer,
  resolveIntake,
  syntheticDocumentText,
  warnBeforeLeaving,
} from './intake-recovery.js';
import './style.css';

const api = new StaffApi();

/** Reuses the WP077 renderer when an authoritative activation transport is supplied. */
export function ActivationPanel({
  snapshot,
  port,
}: {
  snapshot: ActivationConsoleSnapshotV1;
  port: ActivationConsolePortV1;
}) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (host.current === null) return;
    const mounted = mountActivationConsole(host.current, snapshot, port);
    return () => mounted.destroy();
  }, [snapshot, port]);
  return <div ref={host} />;
}

export function StaffApp() {
  const [session, setSession] = useState<StaffJourneyStatus>();
  const [document, setDocument] = useState<StaffDocumentResult>();
  const [queue, setQueue] = useState<Queue>([]);
  const [audit, setAudit] = useState<Audit>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('Connect to the synthetic staff session to begin.');
  const [error, setError] = useState(false);
  const [recovery, dispatch] = useReducer(recoveryReducer, undefined, () =>
    initialRecovery(crypto.randomUUID()),
  );
  const { pending, uncertain } = recovery;
  useEffect(() => {
    if (pending !== undefined) return warnBeforeLeaving(window);
  }, [pending]);

  async function readback() {
    const [nextQueue, nextAudit] = await Promise.all([api.queue(), api.audit()]);
    setQueue(nextQueue);
    setAudit(nextAudit);
  }
  async function act(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await operation();
    } catch (caught) {
      setError(true);
      dispatch({ type: 'failed' });
      setMessage(
        caught instanceof Error ? caught.message : 'The operation could not be confirmed.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function connect() {
    await act(async () => {
      const status = await api.begin();
      setSession(status);
      if (document !== undefined) setDocument(await api.document(document.documentId));
      await readback();
      dispatch({ type: 'readback-confirmed' });
      setMessage('Synthetic staff session connected. Use synthetic information only.');
    });
  }
  async function settle(request: StaffIntakeRequest) {
    await act(async () => {
      const outcome = await resolveIntake(api, request);
      dispatch({ type: 'outcome', request, outcome, freshRequestId: crypto.randomUUID() });
      setError(!['submitted', 'declined'].includes(outcome.kind));
      setMessage(outcomeMessage(outcome));
      if (outcome.kind === 'unconfirmed') return;
      if (outcome.kind === 'submitted') setDocument(outcome.document);
      try {
        await readback();
      } catch {
        setError(true);
        dispatch({ type: 'failed' });
        setMessage(readbackFailureMessage(outcome));
      }
    });
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await settle(
      intakeRequest(recovery, {
        contactEmail: String(form.get('email') ?? ''),
        collectionConsent: form.get('consent') === 'on',
        documentText: String(form.get('document') ?? ''),
        urgency: form.get('urgency') === 'emergency' ? 'emergency' : 'routine',
      }),
    );
  }
  async function change(kind: 'file' | 'sign' | 'withdraw') {
    if (document === undefined) return;
    const selected = document;
    await act(async () => {
      const next =
        kind === 'file'
          ? await api.file(selected.documentId)
          : kind === 'sign'
            ? await api.sign(selected.documentId, selected.version)
            : await api.consent(selected.documentId, false);
      setDocument(next);
      await readback();
      setMessage(
        kind === 'withdraw'
          ? 'Consent withdrawn. Protected actions will be refused.'
          : kind === 'sign'
            ? 'Synthetic signing confirmed. Review the work queue and audit.'
            : 'Document filing confirmed.',
      );
    });
  }
  async function refresh() {
    await act(async () => {
      if (document !== undefined) setDocument(await api.document(document.documentId));
      await readback();
      dispatch({ type: 'readback-confirmed' });
      setMessage(
        pending === undefined
          ? 'Authoritative records refreshed.'
          : 'Work queue and audit refreshed. This does not confirm the intake.',
      );
    });
  }
  const alert = error || pending !== undefined;
  return (
    <>
      <a className="skip" href="#main">
        Skip to staff workspace
      </a>
      <header>
        <strong>PracticeHub</strong>
        <a href="/">Home</a>
        <span>Staff workspace</span>
        <span className="badge">Synthetic · Simulated</span>
      </header>
      <main id="main">
        <h1>Intake and document work</h1>
        <p>
          Local synthetic workflow. Signing uses a simulator; it is not a legal signature or a live
          vendor approval.
        </p>
        <section aria-label="Staff session">
          <h2>Staff session</h2>
          {session ? (
            <p>
              Tenant: {session.tenantId} · Identity: {session.identity} · Document content storage:{' '}
              {session.persistence.blobs === 'durable' ? 'retained' : 'temporary'}
            </p>
          ) : (
            <p>No connected staff session.</p>
          )}
          <button
            disabled={busy}
            onClick={() => {
              void connect();
            }}
          >
            {session ? 'Reconnect staff session' : 'Connect synthetic staff session'}
          </button>
        </section>
        <p
          role={alert ? 'alert' : 'status'}
          aria-live="polite"
          className={alert ? 'notice error' : 'notice'}
        >
          {[message, nextStep(recovery)].filter(Boolean).join(' ')}
        </p>
        <section aria-labelledby="intake-title">
          <h2 id="intake-title">1. Register intake</h2>
          <form
            onSubmit={(event) => {
              void submit(event);
            }}
          >
            <fieldset disabled={busy || !session || uncertain || document !== undefined}>
              <label>
                Synthetic contact email
                <input
                  name="email"
                  type="email"
                  autoComplete="off"
                  required
                  maxLength={254}
                  defaultValue="synthetic@example.invalid"
                />
              </label>
              <label>
                Urgency
                <select name="urgency">
                  <option value="routine">Routine</option>
                  <option value="emergency">Emergency — requires urgent handling</option>
                </select>
              </label>
              <label>
                Synthetic document text
                <textarea
                  name="document"
                  required
                  maxLength={20000}
                  defaultValue={syntheticDocumentText}
                />
              </label>
              <p>The document needs a line such as patient-name: to be filed.</p>
              <label className="check">
                <input name="consent" type="checkbox" /> Collection consent recorded for this
                synthetic intake
              </label>
              <button type="submit">Submit intake</button>
            </fieldset>
          </form>
          {pending ? (
            <button
              disabled={busy || !session}
              onClick={() => {
                void settle(pending);
              }}
            >
              Recover intake
            </button>
          ) : null}
          <p>
            Recovering an uncertain result resends the original details with the same request
            identity, not the current form values. A new intake requires an explicit reset below.
          </p>
        </section>
        <section aria-labelledby="document-title">
          <h2 id="document-title">2. Review and sign</h2>
          {document ? (
            <>
              <p>
                Document {document.documentId} · {document.status} · Version {document.version} ·
                Consent {document.collectionConsent}
              </p>
              <div className="actions">
                <button
                  disabled={
                    busy ||
                    uncertain ||
                    document.status !== 'quarantined' ||
                    document.collectionConsent !== 'granted'
                  }
                  onClick={() => {
                    void change('file');
                  }}
                >
                  File document
                </button>
                <button
                  disabled={
                    busy ||
                    uncertain ||
                    document.status !== 'filed' ||
                    document.collectionConsent !== 'granted'
                  }
                  onClick={() => {
                    void change('sign');
                  }}
                >
                  Request simulated signature
                </button>
                <button
                  disabled={busy || uncertain || document.collectionConsent !== 'granted'}
                  onClick={() => {
                    void change('withdraw');
                  }}
                >
                  Withdraw collection consent
                </button>
              </div>
            </>
          ) : (
            <p>No intake document selected.</p>
          )}
          <button
            disabled={busy || !session}
            onClick={() => {
              void refresh();
            }}
          >
            Refresh authoritative records
          </button>
          <button
            disabled={busy || !session || !mayReset(recovery)}
            onClick={() => {
              setDocument(undefined);
              dispatch({ type: 'reset', freshRequestId: crypto.randomUUID() });
              setMessage(
                'Ready for a new synthetic intake. Prior records remain in the queue and audit.',
              );
            }}
          >
            Start another intake
          </button>
        </section>
        <section aria-labelledby="queue-title">
          <h2 id="queue-title">3. Work queue</h2>
          {queue.length === 0 ? (
            <p>No work items returned.</p>
          ) : (
            <ul>
              {queue.map((entry) => (
                <li key={entry.item.workItemId}>
                  {entry.item.workItemId} · {entry.item.status} · {entry.slaState}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="audit-title">
          <h2 id="audit-title">Audit readback</h2>
          {audit.length === 0 ? (
            <p>No audit records returned.</p>
          ) : (
            <ul>
              {audit.map((entry) => (
                <li key={entry.auditId}>
                  {entry.action} · {entry.decision ?? 'Recorded'} ·{' '}
                  {entry.subjectRef ?? 'Staff session'}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <h2>Activation</h2>
          <p>
            Module activation requires a separately bound authoritative snapshot and approved
            transition service. This journey does not grant activation authority.
          </p>
        </section>
      </main>
    </>
  );
}

const root = typeof document === 'undefined' ? null : document.getElementById('root');
if (root !== null) createRoot(root).render(<StaffApp />);

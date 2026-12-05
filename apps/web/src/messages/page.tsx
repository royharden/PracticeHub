import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

import type {
  SendResult,
  ThreadSummary,
  ThreadView,
} from '../../../server/src/messages-service.js';

/** The part of the shell's `PageShell` (apps/web/src/home/page-contract.ts) this page uses. */
export interface MessagesShell {
  api(path: string, body?: unknown): Promise<Response>;
}

interface Directory {
  readonly threads: readonly ThreadSummary[];
  readonly templates: Readonly<Record<string, string>>;
  readonly timeZones: readonly string[];
}

/** Why the safeguards refused a send, in the words the front desk sees. */
export const refusalText: Readonly<Record<string, string>> = {
  'no-consent-on-record': 'No SMS consent is on record for this patient.',
  'opted-out': 'The patient has withdrawn SMS consent.',
  blocked: 'SMS to this patient is blocked.',
  'consent-expired': 'The patient’s SMS consent has expired.',
  'consent-pending': 'The patient’s SMS consent is still pending.',
  'quiet-hours-deferred':
    'It is quiet hours for the patient (before 8:00 or after 21:00 in their time zone).',
  'carrier-stop': 'The carrier holds a STOP for this number.',
};
const refusal = (reason: string | null) =>
  refusalText[reason ?? ''] ?? 'The send safeguards refused this message.';

const consentText: Readonly<Record<string, string>> = {
  none: 'not on record',
  opted_in: 'given',
  opted_out: 'withdrawn',
  pending: 'pending',
  expired: 'expired',
  blocked: 'blocked',
};

/** A stated refusal has a message; anything else is an unconfirmed outcome. */
async function call<T>(shell: MessagesShell, path: string, body?: unknown): Promise<T> {
  const response = await shell.api(`/api/messages/${path}`, body);
  const value = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok)
    throw new Error(value.error?.message ?? 'The operation could not be confirmed.');
  return value;
}

export function MessagesPage({ shell }: { shell: MessagesShell }) {
  const [directory, setDirectory] = useState<Directory>();
  const [thread, setThread] = useState<ThreadView>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('Loading message threads.');
  const [error, setError] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [zone, setZone] = useState<string>();
  const timeZone = zone ?? thread?.consent.timeZone ?? directory?.timeZones[0] ?? '';

  async function act(operation: () => Promise<string>, failed = false) {
    setBusy(true);
    try {
      setNotice(await operation());
      setError(failed);
    } catch (caught) {
      setError(true);
      setNotice(caught instanceof Error ? caught.message : 'The operation could not be confirmed.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void act(async () => {
      const loaded = await call<Directory>(shell, 'threads');
      setDirectory(loaded);
      return loaded.threads.length === 0
        ? 'This practice has no message threads.'
        : 'Choose a patient thread.';
    });
  }, [shell]);

  function open(threadId: string) {
    void act(async () => {
      const opened = await call<ThreadView>(shell, 'thread', { threadId });
      setThread(opened);
      setZone(undefined);
      return `Thread with ${opened.personRef ?? 'an unmatched sender'} opened.`;
    });
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (thread === undefined) return;
    const templateId = String(new FormData(event.currentTarget).get('template') ?? '');
    setBusy(true);
    void call<SendResult>(shell, 'send', { threadId: thread.threadId, requestId, templateId })
      .then((result) => {
        setThread(result.thread);
        // The same request id is kept only while the outcome is unknown, so a retry cannot
        // send twice.
        setRequestId(crypto.randomUUID());
        setError(result.outcome !== 'sent');
        setNotice(
          result.outcome === 'sent'
            ? 'Message sent through the SMS simulator.'
            : result.outcome === 'refused'
              ? `Not sent. ${refusal(result.reason)}`
              : 'Not delivered. The SMS simulator did not accept the message.',
        );
      })
      .catch((caught: unknown) => {
        setError(true);
        setNotice(
          caught instanceof Error ? caught.message : 'The operation could not be confirmed.',
        );
      })
      .finally(() => setBusy(false));
  }

  function consent(granted: boolean) {
    if (thread === undefined) return;
    void act(async () => {
      setThread(
        await call<ThreadView>(shell, 'consent', { threadId: thread.threadId, granted, timeZone }),
      );
      return granted ? 'SMS consent recorded.' : 'SMS consent withdrawn. Sends will be refused.';
    });
  }

  return (
    <>
      <h1>Messages</h1>
      <p>Simulated SMS on synthetic data. Nothing leaves this computer.</p>
      <p
        role={error ? 'alert' : 'status'}
        aria-live="polite"
        className={error ? 'notice error' : 'notice'}
      >
        {notice}
      </p>
      <section aria-labelledby="threads-title">
        <h2 id="threads-title">Patient threads</h2>
        {directory && directory.threads.length > 0 ? (
          <ul>
            {directory.threads.map((row) => (
              <li key={row.threadId}>
                <button
                  disabled={busy}
                  aria-pressed={thread?.threadId === row.threadId}
                  onClick={() => open(row.threadId)}
                >
                  {row.personRef ?? 'Unmatched sender'} · {row.purpose} · {row.status}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p>No message threads.</p>
        )}
      </section>
      {thread && directory ? (
        <section aria-labelledby="thread-title">
          <h2 id="thread-title">Thread with {thread.personRef ?? 'an unmatched sender'}</h2>
          <h3>Messages</h3>
          {thread.messages.length > 0 ? (
            <ol aria-label="Messages in this thread">
              {thread.messages.map((message) => (
                <li key={message.messageId}>
                  <strong>{message.direction === 'outbound' ? 'Practice' : 'Patient'}:</strong>{' '}
                  {message.text}{' '}
                  <small>
                    {new Date(message.occurredAt).toLocaleString()} · Delivery:{' '}
                    {message.deliveryState}
                  </small>
                </li>
              ))}
            </ol>
          ) : (
            <p>No messages yet.</p>
          )}
          {thread.refusals.length > 0 ? (
            <>
              <h3>Sends refused</h3>
              <ul aria-label="Sends refused for this patient">
                {thread.refusals.map((row, index) => (
                  <li key={`${row.occurredAt}-${String(index)}`}>
                    {new Date(row.occurredAt).toLocaleString()} · {refusal(row.reason)}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <form onSubmit={send}>
            <fieldset disabled={busy || thread.status !== 'open' || thread.personRef === null}>
              <label>
                Message
                <select name="template">
                  {Object.entries(directory.templates).map(([id, text]) => (
                    <option key={id} value={id}>
                      {text}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit">Send message</button>
            </fieldset>
          </form>
          <h3>SMS consent</h3>
          <p>
            Consent is {consentText[thread.consent.state] ?? thread.consent.state}
            {thread.consent.timeZone ? ` · Patient time zone ${thread.consent.timeZone}` : ''}. It
            is read again at the moment each message is sent.
          </p>
          <form onSubmit={(event) => event.preventDefault()}>
            <fieldset disabled={busy || thread.personRef === null}>
              <label>
                Patient time zone
                <select value={timeZone} onChange={(event) => setZone(event.target.value)}>
                  {directory.timeZones.map((zone) => (
                    <option key={zone} value={zone}>
                      {zone}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" onClick={() => consent(true)}>
                Record SMS consent
              </button>
              <button type="button" onClick={() => consent(false)}>
                Withdraw SMS consent
              </button>
            </fieldset>
          </form>
        </section>
      ) : null}
    </>
  );
}

export function mount(root: HTMLElement, shell: MessagesShell): void {
  createRoot(root).render(<MessagesPage shell={shell} />);
}

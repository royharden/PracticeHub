import { useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

import { VisitApi } from './api.js';
import type { NoteText, VisitNote, VisitOverview, VisitView } from './api.js';
import '../staff/style.css';

const api = new VisitApi();
const sections = ['subjective', 'objective', 'assessment', 'plan'] as const;
const empty: NoteText = { subjective: '', objective: '', assessment: '', plan: '' };

function noteText(form: HTMLFormElement): NoteText {
  const data = new FormData(form);
  const read = (name: string) => String(data.get(name) ?? '');
  return {
    subjective: read('subjective'),
    objective: read('objective'),
    assessment: read('assessment'),
    plan: read('plan'),
  };
}

function NoteFields({ text }: { text: NoteText }) {
  return (
    <>
      {sections.map((name) => (
        <label key={name}>
          {name[0]?.toUpperCase() + name.slice(1)}
          <textarea name={name} required maxLength={4000} defaultValue={text[name]} />
        </label>
      ))}
    </>
  );
}

function SignedNote({ note }: { note: VisitNote }) {
  return (
    <article aria-label={note.kind === 'note' ? 'Signed note' : 'Signed addendum'}>
      <h3>{note.kind === 'note' ? 'Signed note' : `Addendum: ${note.reason}`}</h3>
      <p>
        Signed by {note.signedBy} at {note.signedAt} (simulated signature). Read-only.
      </p>
      <dl>
        {sections.map((name) => (
          <div key={name}>
            <dt>{name[0]?.toUpperCase() + name.slice(1)}</dt>
            <dd>{note.soap[name]}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

export function VisitApp() {
  const [overview, setOverview] = useState<VisitOverview>();
  const [visit, setVisit] = useState<VisitView>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('Connect to the synthetic staff session to begin.');
  const [error, setError] = useState(false);

  async function act(done: string, operation: () => Promise<VisitView | undefined>) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      const next = await operation();
      if (next) setVisit(next);
      setOverview(await api.overview());
      setMessage(done);
    } catch (caught) {
      setError(true);
      setMessage(
        caught instanceof Error ? caught.message : 'The operation could not be confirmed.',
      );
    } finally {
      setBusy(false);
    }
  }
  function submit(
    event: FormEvent<HTMLFormElement>,
    done: string,
    send: (form: HTMLFormElement) => Promise<VisitView>,
  ) {
    event.preventDefault();
    const form = event.currentTarget;
    void act(done, () => send(form));
  }

  const draft = visit?.notes.find(
    (note) => note.kind === 'note' && note.state !== 'signed-in-authority',
  );
  const signed = visit?.notes.filter((note) => note.state === 'signed-in-authority') ?? [];
  const latest = signed.at(-1);
  return (
    <>
      <a className="skip" href="#main">
        Skip to visit workspace
      </a>
      <header>
        <strong>PracticeHub</strong>
        <span>Visit notes</span>
        <span className="badge">Synthetic · Simulated</span>
      </header>
      <main id="main">
        <h1>Visit notes</h1>
        <section aria-label="Staff session">
          <h2>Staff session</h2>
          {overview ? (
            <p>
              Practice: {overview.tenantId} · Person: {overview.actorRef} · Role:{' '}
              {overview.roles.join(', ') || 'none'}
            </p>
          ) : (
            <p>No connected staff session.</p>
          )}
          <button
            disabled={busy}
            onClick={() => {
              void act('Connected.', async () => {
                setOverview(await api.connect());
                return undefined;
              });
            }}
          >
            {overview ? 'Reconnect staff session' : 'Connect synthetic staff session'}
          </button>
        </section>
        <p
          role={error ? 'alert' : 'status'}
          aria-live="polite"
          className={error ? 'notice error' : 'notice'}
        >
          {message}
        </p>
        {overview ? (
          <section aria-labelledby="visits-title">
            <h2 id="visits-title">Visits</h2>
            <form
              onSubmit={(event) =>
                submit(event, 'Visit opened.', (form) =>
                  api.open(String(new FormData(form).get('patient') ?? '')),
                )
              }
            >
              <fieldset disabled={busy}>
                <label>
                  Patient
                  <select name="patient" required>
                    {overview.patients.map((patient) => (
                      <option key={patient.personId} value={patient.personId}>
                        {patient.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit">Open visit</button>
              </fieldset>
            </form>
            {overview.visits.length === 0 ? (
              <p>No visits in this practice yet.</p>
            ) : (
              <ul>
                {overview.visits.map((row) => (
                  <li key={row.visitId}>
                    <button
                      disabled={busy}
                      aria-current={row.visitId === visit?.visitId ? 'true' : undefined}
                      onClick={() => {
                        void act('Visit loaded.', () => api.view(row.visitId));
                      }}
                    >
                      {row.patientName} · {row.openedAt} · {row.status}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
        {visit ? (
          <section
            aria-labelledby="visit-title"
            key={`${visit.visitId}:${visit.notes.length}:${visit.status}`}
          >
            <h2 id="visit-title">
              Visit for {visit.patientName} · {visit.status}
            </h2>
            <p>Assigned clinician: {visit.assignedClinicianRef}</p>
            {visit.content === 'withheld' ? <p>The note text is withheld for your role.</p> : null}
            {signed.map((note) => (
              <SignedNote key={note.noteId} note={note} />
            ))}
            {visit.status !== 'signed' && visit.content === 'shown' ? (
              <form
                onSubmit={(event) =>
                  submit(event, 'Note saved.', (form) => api.save(visit.visitId, noteText(form)))
                }
              >
                <fieldset disabled={busy}>
                  <legend>Note (draft)</legend>
                  <NoteFields text={draft?.soap ?? empty} />
                  <button type="submit">Save note</button>
                </fieldset>
              </form>
            ) : null}
            <button
              disabled={busy || visit.status === 'signed'}
              onClick={() => {
                void act('Note signed. It is now read-only.', () => api.sign(visit.visitId));
              }}
            >
              Sign note
            </button>
            {visit.status === 'signed' ? (
              <form
                onSubmit={(event) =>
                  submit(event, 'Addendum signed and added.', (form) =>
                    api.addendum(
                      visit.visitId,
                      String(new FormData(form).get('reason') ?? ''),
                      noteText(form),
                    ),
                  )
                }
              >
                <fieldset disabled={busy}>
                  <legend>Add an addendum</legend>
                  <label>
                    Reason for the addendum
                    <input name="reason" required maxLength={500} autoComplete="off" />
                  </label>
                  <NoteFields text={latest?.soap ?? empty} />
                  <button type="submit">Sign and add addendum</button>
                </fieldset>
              </form>
            ) : null}
          </section>
        ) : null}
      </main>
    </>
  );
}

const root = typeof document === 'undefined' ? null : document.getElementById('visit-root');
if (root) createRoot(root).render(<VisitApp />);

import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

import type { MountPage } from '../home/page-contract.js';
import { VisitApi } from './api.js';
import type { NoteText, VisitNote, VisitOverview, VisitView } from './api.js';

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

export function VisitApp({ api }: { api: VisitApi }) {
  const [overview, setOverview] = useState<VisitOverview>();
  const [visit, setVisit] = useState<VisitView>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('Loading visits.');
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

  // Runs once: the shell has already connected, so the page can read straight away.
  useEffect(() => {
    // The schedule links to /visit/appointment/<id>: that opens, or reopens, the visit of the booking.
    const appointmentId = /^\/visit\/appointment\/([a-z0-9-]+)$/.exec(
      window.location.pathname,
    )?.[1];
    void act(
      appointmentId ? 'Visit opened from the appointment.' : 'Choose a visit, or open one.',
      () => (appointmentId ? api.openFromAppointment(appointmentId) : Promise.resolve(undefined)),
    );
  }, []);

  const draft = visit?.notes.find(
    (note) => note.kind === 'note' && note.state !== 'signed-in-authority',
  );
  const signed = visit?.notes.filter((note) => note.state === 'signed-in-authority') ?? [];
  const latest = signed.at(-1);
  return (
    <>
      <h1>Visit notes</h1>
      {overview ? (
        <p>Your role here: {overview.roles.join(', ') || 'none'}. Signing is simulated.</p>
      ) : null}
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
          {visit.status !== 'signed' && visit.status !== 'paid' && visit.content === 'shown' ? (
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
            disabled={busy || visit.status === 'signed' || visit.status === 'paid'}
            onClick={() => {
              void act('Note signed. It is now read-only.', () => api.sign(visit.visitId));
            }}
          >
            Sign note
          </button>
          {visit.status === 'signed' ? (
            <p>
              <a href={`/checkout?visit=${visit.visitId}&patient=${visit.personId}`}>
                Take payment for this visit
              </a>
            </p>
          ) : null}
          {visit.status === 'signed' || visit.status === 'paid' ? (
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
    </>
  );
}

export const mount: MountPage = (root, shell) => {
  createRoot(root).render(<VisitApp api={new VisitApi(shell)} />);
};

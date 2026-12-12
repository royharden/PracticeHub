import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

import { ScheduleApi } from './api.js';
import type { ScheduleAppointment, ScheduleDay, ScheduleOptions, ShellCall } from './api.js';
import './style.css';

const today = () => new Date().toISOString().slice(0, 10);
const statusLabels = { booked: 'Booked', 'checked-in': 'Checked in', seen: 'Seen' } as const;

/** Front desk schedule: one provider's day, with book, move and cancel. */
export function SchedulePage({ api, practice }: { api: ScheduleApi; practice: string }) {
  const client = api;
  const [options, setOptions] = useState<ScheduleOptions>();
  const [providerId, setProviderId] = useState('');
  const [date, setDate] = useState(today);
  const [day, setDay] = useState<ScheduleDay>();
  const [moveTimes, setMoveTimes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('Loading the schedule.');
  const [error, setError] = useState(false);

  async function act(operation: () => Promise<string>) {
    setBusy(true);
    try {
      setMessage(await operation());
      setError(false);
    } catch (caught) {
      setError(true);
      setMessage(
        caught instanceof Error ? caught.message : 'The operation could not be confirmed.',
      );
    } finally {
      setBusy(false);
    }
  }
  async function load(provider: string, on: string) {
    if (provider === '' || on === '') return;
    setDay(await client.day(provider, on));
  }

  useEffect(() => {
    void act(async () => {
      const loaded = await client.options();
      const first = loaded.providers[0]?.providerId ?? '';
      setOptions(loaded);
      setProviderId(first);
      await load(first, date);
      return 'Schedule loaded. Synthetic people only.';
    });
    // Runs once: the option lists do not change while the page is open.
  }, []);

  function show(provider: string, on: string) {
    setProviderId(provider);
    setDate(on);
    void act(async () => {
      await load(provider, on);
      return `Showing ${on}.`;
    });
  }
  /** Reload after a refusal too, so the day on screen is what the server holds. */
  function change(operation: () => Promise<string>) {
    void act(async () => {
      try {
        return await operation();
      } finally {
        await load(providerId, date).catch(() => undefined);
      }
    });
  }
  function book(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    change(async () => {
      const result = await client.book({
        requestId: crypto.randomUUID(),
        providerId,
        patientId: String(form.get('patient') ?? ''),
        date,
        time: String(form.get('time') ?? ''),
      });
      return `Booked ${result.appointment.patientName} at ${result.appointment.time}.`;
    });
  }
  function move(appointment: ScheduleAppointment) {
    const time = moveTimes[appointment.appointmentId] ?? '';
    change(async () => {
      const result = await client.move(appointment, time);
      return `Moved ${result.appointment.patientName} to ${result.appointment.time}.`;
    });
  }
  function cancel(appointment: ScheduleAppointment) {
    change(async () => {
      const result = await client.cancel(appointment);
      return `Cancelled ${result.appointment.patientName} at ${result.appointment.time}.`;
    });
  }

  const times = options?.times ?? [];
  const booked = new Map(day?.appointments.map((entry) => [entry.time, entry]));
  return (
    <>
      <div className="schedule">
        <h1>Schedule</h1>
        <p>Practice: {practice}. Synthetic people only; times are practice time.</p>
        <form className="filters" onSubmit={(event) => event.preventDefault()}>
          <label>
            Provider
            <select
              value={providerId}
              disabled={busy}
              onChange={(event) => show(event.target.value, date)}
            >
              {options?.providers.map((provider) => (
                <option key={provider.providerId} value={provider.providerId}>
                  {provider.providerId}
                </option>
              ))}
            </select>
          </label>
          <label>
            Day
            <input
              type="date"
              value={date}
              disabled={busy}
              required
              onChange={(event) => show(providerId, event.target.value)}
            />
          </label>
        </form>
        <p
          role={error ? 'alert' : 'status'}
          aria-live="polite"
          className={error ? 'notice error' : 'notice'}
        >
          {message}
        </p>
        <section aria-labelledby="day-title">
          <h2 id="day-title">Appointments on {date}</h2>
          {day === undefined ? (
            <p>No day loaded.</p>
          ) : day.appointments.length === 0 ? (
            <p>No appointments this day.</p>
          ) : null}
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Patient</th>
                <th scope="col">Status</th>
                <th scope="col">Change</th>
              </tr>
            </thead>
            <tbody>
              {times.map((time) => {
                const entry = booked.get(time);
                return (
                  <tr key={time} className={entry ? 'booked' : undefined}>
                    <th scope="row">{time}</th>
                    <td>{entry ? entry.patientName : 'Free'}</td>
                    <td>
                      {entry ? (
                        <>
                          {statusLabels[entry.status]}{' '}
                          {/* Opening the visit checks the patient in; the visit page asks the server. */}
                          <a href={`/visit/appointment/${entry.appointmentId}`}>
                            {entry.status === 'booked' ? 'Open visit for' : 'Go to visit for'}{' '}
                            {entry.patientName}
                          </a>
                        </>
                      ) : null}
                    </td>
                    <td>
                      {entry ? (
                        <div className="actions">
                          <label>
                            New time for {entry.patientName}
                            <select
                              value={moveTimes[entry.appointmentId] ?? ''}
                              disabled={busy}
                              onChange={(event) =>
                                setMoveTimes({
                                  ...moveTimes,
                                  [entry.appointmentId]: event.target.value,
                                })
                              }
                            >
                              <option value="">Choose a time</option>
                              {times
                                .filter((option) => option !== time)
                                .map((option) => (
                                  <option key={option} value={option}>
                                    {option}
                                  </option>
                                ))}
                            </select>
                          </label>
                          <button
                            disabled={busy || (moveTimes[entry.appointmentId] ?? '') === ''}
                            onClick={() => move(entry)}
                          >
                            Move {entry.patientName}
                          </button>
                          <button disabled={busy} onClick={() => cancel(entry)}>
                            Cancel {entry.patientName} at {time}
                          </button>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
        <section aria-labelledby="book-title">
          <h2 id="book-title">Book an appointment</h2>
          <form onSubmit={book}>
            <fieldset disabled={busy || day === undefined}>
              <label>
                Patient
                <select name="patient" required>
                  {options?.patients.map((patient) => (
                    <option key={patient.patientId} value={patient.patientId}>
                      {patient.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Time
                <select name="time" required>
                  {times.map((time) => (
                    <option key={time} value={time}>
                      {booked.has(time) ? `${time} (taken)` : time}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit">Book appointment</button>
            </fieldset>
          </form>
        </section>
      </div>
    </>
  );
}

/** Feature page entry (`apps/web/src/home/page-contract.ts`): the shell supplies root and API. */
export function mount(
  root: HTMLElement,
  shell: { readonly connection: { readonly practice: string }; readonly api: ShellCall },
): void {
  createRoot(root).render(
    <SchedulePage api={new ScheduleApi(shell.api)} practice={shell.connection.practice} />,
  );
}

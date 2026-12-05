/// <reference types="vite/client" />
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import type { ShellState } from '../../../server/src/shell-http.js';
import type { MountPage, PageShell } from './page-contract.js';
import '../staff/style.css';
import './home.css';

type Connected = NonNullable<ShellState['connected']>;

/** Every feature's page entry, loaded only when its page is opened. */
const pages = import.meta.glob<{ mount: MountPage }>(['../*/page.ts', '../*/page.tsx']);

export function pageLoader(pathname: string) {
  const folder = pathname.split('/')[1] ?? '';
  return pages[`../${folder}/page.tsx`] ?? pages[`../${folder}/page.ts`];
}

async function shellRequest(path: string, body?: unknown): Promise<ShellState> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const value = (await response.json()) as ShellState & { error?: { message?: string } };
  if (!response.ok) throw new Error(value.error?.message ?? 'The connection was not confirmed.');
  return value;
}

function pageShell(connected: Connected): PageShell {
  return {
    connection: {
      role: connected.role,
      practice: connected.practice,
      person: connected.person,
    },
    api: (path, body) =>
      fetch(path, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body === undefined
          ? {}
          : {
              headers: { 'content-type': 'application/json', 'x-ph-csrf': connected.csrf },
              body: JSON.stringify(body),
            }),
      }),
  };
}

function FeaturePage({
  load,
  connected,
}: {
  load: () => Promise<{ mount: MountPage }>;
  connected: Connected;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    load().then(
      (page) => {
        if (current && host.current !== null) page.mount(host.current, pageShell(connected));
      },
      () => setFailed(true),
    );
    return () => {
      current = false;
    };
  }, [load, connected]);
  return failed ? <p role="alert">This page could not be loaded.</p> : <div ref={host} />;
}

export function Home({
  state,
  message,
  onConnect,
}: {
  state: ShellState | undefined;
  message: string;
  onConnect: (key: string) => void;
}) {
  const connected = state?.connected ?? null;
  return (
    <>
      <h1>Welcome to PracticeHub</h1>
      <p>
        One working day at a small practice, on this computer, with made-up people. Choose a door to
        work as that person.
      </p>
      <p role="status" className="notice">
        {message}
      </p>
      <section aria-labelledby="doors-title">
        <h2 id="doors-title">Doors</h2>
        <ul className="doors">
          {(state?.connections ?? []).map((door) => (
            <li key={door.key}>
              <button
                aria-pressed={connected?.key === door.key}
                onClick={() => onConnect(door.key)}
              >
                {door.label}
              </button>
            </li>
          ))}
        </ul>
      </section>
      {connected ? (
        <section aria-labelledby="pages-title">
          <h2 id="pages-title">{connected.label} pages</h2>
          {connected.pages.length === 0 ? (
            <p>No pages for this role yet.</p>
          ) : (
            <ul className="doors">
              {connected.pages.map((page) => (
                <li key={page.href}>
                  <a href={page.href}>{page.label}</a>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </>
  );
}

export function Shell({ pathname }: { pathname: string }) {
  const [state, setState] = useState<ShellState>();
  const [message, setMessage] = useState('Loading the doors.');
  useEffect(() => {
    shellRequest('/api/shell').then(
      (next) => {
        setState(next);
        setMessage(
          next.connected
            ? `Connected as ${next.connected.person}.`
            : 'Not connected. Choose a door.',
        );
      },
      (error: Error) => setMessage(error.message),
    );
  }, []);
  function connect(key: string) {
    shellRequest('/api/shell/connect', { connection: key }).then(
      (next) => {
        setState(next);
        setMessage(`Connected as ${next.connected?.person ?? key}.`);
      },
      (error: Error) => setMessage(error.message),
    );
  }
  const connected = state?.connected ?? null;
  const load = pathname === '/' ? undefined : pageLoader(pathname);
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header>
        <strong>PracticeHub</strong>
        {pathname === '/' ? null : <a href="/">Home</a>}
        <span>{connected ? connected.practice : 'No practice selected'}</span>
        <span>{connected ? `${connected.person} · ${connected.label}` : 'Not connected'}</span>
        <span className="badge">Synthetic · Simulated</span>
      </header>
      <main id="main">
        {pathname === '/' ? (
          <Home state={state} message={message} onConnect={connect} />
        ) : load && connected ? (
          <FeaturePage load={load} connected={connected} />
        ) : (
          <>
            <h1>{load ? 'Connect first' : 'Page not found'}</h1>
            <p role="status">{load ? message : 'There is no page at this address.'}</p>
            <p>
              <a href="/">Go to the home page</a>
            </p>
          </>
        )}
      </main>
    </>
  );
}

const root = typeof document === 'undefined' ? null : document.getElementById('root');
if (root !== null) {
  // The staff workspace keeps its own page and draws itself into the same element.
  if (window.location.pathname === '/front-desk') void import('../staff/index.js');
  else createRoot(root).render(<Shell pathname={window.location.pathname} />);
}

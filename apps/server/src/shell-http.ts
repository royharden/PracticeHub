import { randomBytes, timingSafeEqual } from 'node:crypto';

import { createAuthSessionLoader } from '../../../modules/identity/src/auth-session-store.js';
import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import {
  featureError,
  featureJson,
  type FeatureConnection,
  type FeatureMount,
  type FeatureRole,
} from './feature-mounts.js';

/** One way to be someone in this launch. Built from the launcher's configuration only. */
export interface ShellConnection {
  /** `front-desk`, `clinician`, `second-practice`, `member` or `administrator`. */
  readonly key: string;
  /** Text on the home-page door. */
  readonly label: string;
  readonly role: FeatureRole;
  readonly tenantId: string;
  /** The `identity.auth_session` row the launcher wrote for this person. */
  readonly sessionId: string;
  /** When given, the session row must belong to this person or the connection is refused. */
  readonly personId?: string;
  /** Pages that existed before the feature-mount list. */
  readonly pages: readonly ShellPage[];
  /** Cookies of those earlier pages, set together with the shell's own on connecting. */
  readonly cookies?: readonly string[];
}

export interface ShellPage {
  readonly label: string;
  readonly href: string;
}

/** What `GET /api/shell` and `POST /api/shell/connect` answer. */
export interface ShellState {
  readonly connections: readonly { readonly key: string; readonly label: string }[];
  readonly connected: {
    readonly key: string;
    readonly label: string;
    readonly role: FeatureRole;
    readonly practice: string;
    readonly person: string;
    readonly csrf: string;
    readonly pages: readonly ShellPage[];
  } | null;
}

export interface ShellOptions {
  /** `http://127.0.0.1:<port>` of this launch. */
  readonly origin: string;
  readonly pool: TenantPool;
  readonly now: () => string;
  readonly connections: readonly ShellConnection[];
  readonly mounts: readonly FeatureMount[];
}

export interface Shell {
  /** Answers `/api/shell` and `/api/shell/connect`. */
  handle(request: Request): Promise<Response>;
  /** The connection the shell cookie selects, with its session reloaded from the database. */
  connect(
    request: Request,
  ): Promise<{ readonly connection: FeatureConnection; readonly csrf: string } | null>;
  /** The configured connection the cookie names, without a database read; undefined: no cookie. */
  selected(request: Request): ShellConnection | null | undefined;
}

const namesSql = `SELECT t.display_name,
  (SELECT n.given_name || ' ' || n.family_name FROM identity.person_name n
    WHERE n.tenant_id = t.tenant_id AND n.person_id = $2
    ORDER BY (n.name_kind = 'affirmed') DESC, n.revision DESC LIMIT 1) AS person
FROM platform_core.tenant t WHERE t.tenant_id = $1`;

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createShell(options: ShellOptions): Shell {
  const origin = new URL(options.origin);
  const keys = options.connections.map((connection) => connection.key);
  const sessions = options.connections.map((connection) => connection.sessionId);
  if (
    options.connections.length === 0 ||
    new Set(keys).size !== keys.length ||
    new Set(sessions).size !== sessions.length
  ) {
    throw new Error('Shell connections need distinct keys and distinct sessions.');
  }
  // Opaque values made for this process: the browser never sees a session identifier.
  const secrets = new Map(
    options.connections.map((connection) => [
      connection,
      { cookie: randomBytes(32).toString('hex'), csrf: randomBytes(32).toString('hex') },
    ]),
  );
  const runner = createTenantTransactionRunner(options.pool);
  const loadSession = createAuthSessionLoader({
    transaction: runner.transaction,
    tenantForSession: (sessionId) =>
      options.connections.find((connection) => connection.sessionId === sessionId)?.tenantId ??
      null,
    now: options.now,
  });

  function selected(request: Request): ShellConnection | null | undefined {
    const cookies = (request.headers.get('cookie') ?? '')
      .split(';')
      .map((value) => value.trim())
      .filter((value) => value.startsWith('ph_shell='));
    if (cookies.length === 0) return undefined;
    const value = cookies[0]?.slice('ph_shell='.length) ?? '';
    if (cookies.length !== 1) return null;
    return (
      options.connections.find((connection) =>
        equal(value, secrets.get(connection)?.cookie ?? ''),
      ) ?? null
    );
  }

  async function resolve(entry: ShellConnection) {
    const session = await loadSession(entry.sessionId);
    const principal = entry.role === 'member' ? 'portal' : 'staff';
    if (!session || session.principal !== principal || session.synthetic !== true) return null;
    if (entry.personId !== undefined && session.personId !== entry.personId) return null;
    return { connection: { role: entry.role, session }, csrf: secrets.get(entry)?.csrf ?? '' };
  }

  async function state(entry: ShellConnection | null | undefined): Promise<ShellState> {
    const connections = options.connections.map(({ key, label }) => ({ key, label }));
    const resolved = entry ? await resolve(entry) : null;
    if (!entry || !resolved) return { connections, connected: null };
    const { session } = resolved.connection;
    const names = await runner.transaction(session.tenantId, (exec) =>
      exec.query(namesSql, [session.tenantId, session.personId]),
    );
    const row = names.rows[0];
    return {
      connections,
      connected: {
        key: entry.key,
        label: entry.label,
        role: entry.role,
        practice:
          typeof row?.['display_name'] === 'string' ? row['display_name'] : session.tenantId,
        person: typeof row?.['person'] === 'string' ? row['person'] : session.personId,
        csrf: resolved.csrf,
        pages: [
          ...entry.pages,
          ...options.mounts
            .filter((mount) => mount.page !== null && mount.doors.includes(entry.role))
            .map((mount) => ({ label: mount.label, href: '/' + mount.page })),
        ],
      },
    };
  }

  return {
    selected,
    async connect(request) {
      const entry = selected(request);
      return entry ? resolve(entry) : null;
    },
    async handle(request) {
      const url = new URL(request.url);
      const host = request.headers.get('host');
      if (
        url.origin !== origin.origin ||
        url.search !== '' ||
        (host !== null && host !== origin.host) ||
        ['cross-site', 'same-site'].includes(request.headers.get('sec-fetch-site') ?? '')
      ) {
        return featureError('origin-refused', 403, 'Open the app from its assigned local address.');
      }
      try {
        if (url.pathname === '/api/shell' && request.method === 'GET') {
          return featureJson(await state(selected(request)));
        }
        if (url.pathname !== '/api/shell/connect') {
          return featureError('not-found', 404, 'Route unavailable.');
        }
        if (request.method !== 'POST') {
          return featureError('method-refused', 405, 'Method unavailable.');
        }
        if (request.headers.get('origin') !== origin.origin) {
          return featureError('origin-refused', 403, 'A same-origin request is required.');
        }
        let body: unknown;
        try {
          body = JSON.parse(await request.text());
        } catch {
          body = null;
        }
        const key =
          typeof body === 'object' && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>)['connection']
            : undefined;
        const entry = options.connections.find((connection) => connection.key === key);
        if (!entry) return featureError('invalid-request', 400, 'Unknown connection.');
        const next = await state(entry);
        if (!next.connected) {
          return featureError('unauthorized', 401, 'This session has ended. Start the app again.');
        }
        const response = featureJson(next);
        const cookie = secrets.get(entry)?.cookie ?? '';
        response.headers.append(
          'set-cookie',
          `ph_shell=${cookie}; HttpOnly; SameSite=Strict; Path=/`,
        );
        for (const earlier of entry.cookies ?? []) response.headers.append('set-cookie', earlier);
        return response;
      } catch {
        return featureError(
          'dependency-unavailable',
          503,
          'The operation could not be confirmed. Refresh before retrying.',
        );
      }
    },
  };
}

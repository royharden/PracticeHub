import { beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type * as NodeHttp from 'node:http';

const { createServerMock } = vi.hoisted(() => ({ createServerMock: vi.fn() }));
vi.mock('node:http', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeHttp>()),
  createServer: createServerMock,
}));
// The journey module graph is the slow import here (about a second idle, past the hook timeout on
// a loaded machine) and no case below sends a request, so the service is never called. Its real
// construction from these factories is covered in staff-journey.test.ts.
vi.mock('./staff-journey.js', () => ({
  createNativeStaffJourneyDependencies: (bindings: unknown) => bindings,
  createStaffJourneyService: () => ({}),
}));

import {
  createStaffScenario,
  parseStaffMainConfig,
  startStaffJourney,
  wholeSecondNow,
} from './staff-main.js';
import type { StaffMainConfig } from './staff-main.js';
import type { AuthSession } from '../../../modules/identity/src/authn.js';

const session = { tenantId: 'northwind-synthetic' } as unknown as AuthSession;
const subject = { subjectPersonId: 'np-alex-rivera', subjectEndpointId: 'nce-alex-portal-email' };
const grantRow = {
  tenant_id: 'northwind-synthetic',
  capability_id: 'documents.records',
  scope: {},
  state: 'simulated',
  since_event_id: 'evt-1',
  evidence_refs: ['evidence'],
  rollback_ref: 'rollback',
  synthetic: true,
};
const restricted = {
  current_role: 'practicehub_app',
  login_role: 'practicehub_app',
  row_security: 'on',
  current_super: false,
  current_bypass: false,
  current_create_role: false,
  current_create_db: false,
  current_replication: false,
  login_super: false,
  login_bypass: false,
  login_create_role: false,
  login_create_db: false,
  login_replication: false,
};

function pool(rows: readonly Record<string, unknown>[] = [grantRow]) {
  const statements: string[] = [];
  return {
    statements,
    async connect() {
      return {
        release() {},
        async query(text: string) {
          statements.push(text);
          if (text.includes('session_user')) return { rows: [restricted] };
          if (text.includes('capability_grant')) return { rows: [...rows] };
          return { rows: [] };
        },
      };
    },
  };
}

const valid = {
  port: 20189,
  sessionId: 'nsn-staff-journey-abc',
  tenantId: 'northwind-synthetic',
  subjectPersonId: 'np-alex-rivera',
  subjectEndpointId: 'nce-alex-portal-email',
  webRoot: 'dist',
  database: {
    host: '127.0.0.1',
    port: 20180,
    database: 'practicehub',
    user: 'practicehub_app',
    password: 'synthetic',
  },
  objectStore: {
    synthetic: true,
    endPoint: '127.0.0.1',
    port: 20187,
    useSSL: false,
    accessKey: 'synthetic',
    secretKey: 'synthetic',
  },
} satisfies StaffMainConfig;

/** An event source only: listen records a request and never opens a socket. */
class MemoryServer extends EventEmitter {
  listening = false;
  requestTimeout = 0;
  headersTimeout = 0;
  maxHeadersCount = 0;
  private requested!: () => void;
  readonly listenRequested = new Promise<void>((resolve) => {
    this.requested = resolve;
  });
  readonly listen = vi.fn(() => {
    this.requested();
    this.onListen?.();
    return this;
  });

  constructor(private readonly onListen?: () => void) {
    super();
  }
}

describe('staff listener readiness without sockets', () => {
  beforeAll(async () => {
    // Module setup is separate from the event ordering under test; no timeout is raised.
    await import('../../../adapters/minio/src/blob-store.js');
  });

  it('does not release the awaiting caller until listening, then removes startup handlers', async () => {
    // what_bug_this_catches: Server.listen returns before listening, allowing a premature workspace message.
    const server = new MemoryServer();
    createServerMock.mockReturnValue(server);
    const announced: string[] = [];
    const started = startStaffJourney(valid, () => pool()).then((result) => {
      announced.push('listening');
      return result;
    });
    await server.listenRequested;
    expect(server.listen).toHaveBeenCalledWith(valid.port, '127.0.0.1');
    expect(announced).toEqual([]);
    server.listening = true;
    server.emit('listening');
    expect(await started).toBe(server);
    expect(announced).toEqual(['listening']);
    expect(server.listenerCount('listening')).toBe(0);
    expect(server.listenerCount('error')).toBe(0);
  });

  it('rejects a bind error without announcing readiness or retaining startup handlers', async () => {
    // what_bug_this_catches: EADDRINUSE used to arrive after the startup promise had resolved.
    const server = new MemoryServer();
    createServerMock.mockReturnValue(server);
    const announce = vi.fn();
    const error = Object.assign(new Error('synthetic bind failure'), { code: 'EADDRINUSE' });
    const started = startStaffJourney(valid, () => pool()).then((result) => {
      announce();
      return result;
    });
    const rejected = expect(started).rejects.toBe(error);
    await server.listenRequested;
    server.emit('error', error);
    await rejected;
    expect(announce).not.toHaveBeenCalled();
    expect(server.listenerCount('listening')).toBe(0);
    expect(server.listenerCount('error')).toBe(0);
  });

  it('observes listening emitted synchronously inside listen', async () => {
    // what_bug_this_catches: attaching readiness handlers after listen misses an already-fired event.
    const server = new MemoryServer(() => {
      server.listening = true;
      server.emit('listening');
    });
    createServerMock.mockReturnValue(server);
    expect(await startStaffJourney(valid, () => pool())).toBe(server);
  });

  it('rejects an error emitted synchronously inside listen', async () => {
    // what_bug_this_catches: the bind-error race must reject rather than escape without a handler.
    const error = new Error('synthetic synchronous bind failure');
    const server = new MemoryServer(() => server.emit('error', error));
    createServerMock.mockReturnValue(server);
    await expect(startStaffJourney(valid, () => pool())).rejects.toBe(error);
    expect(server.listenerCount('listening')).toBe(0);
    expect(server.listenerCount('error')).toBe(0);
  });

  it('cleans up and rejects when listen throws synchronously', async () => {
    // what_bug_this_catches: a thrown listen call must not leave readiness handlers attached.
    const error = new Error('synthetic listen exception');
    const server = new MemoryServer(() => {
      throw error;
    });
    createServerMock.mockReturnValue(server);
    await expect(startStaffJourney(valid, () => pool())).rejects.toBe(error);
    expect(server.listenerCount('listening')).toBe(0);
    expect(server.listenerCount('error')).toBe(0);
  });
});

describe('staff journey bootstrap', () => {
  it('reads grants inside the tenant transaction and hard-codes no state', async () => {
    const database = pool([{ ...grantRow, state: 'scaffolded' }]);
    const scenario = createStaffScenario(subject, database as never, () => '2026-10-31T12:00:00Z');
    const result = await scenario(session);
    expect(result.grants).toEqual([
      expect.objectContaining({ capabilityId: 'documents.records', state: 'scaffolded' }),
    ]);
    const tenantBound = database.statements.findIndex((text) => text.includes('SET LOCAL'));
    const read = database.statements.findIndex((text) => text.includes('capability_grant'));
    expect(tenantBound).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(tenantBound);
  });

  it('returns an empty grant list when the database holds none', async () => {
    const scenario = createStaffScenario(subject, pool([]) as never, wholeSecondNow);
    expect((await scenario(session)).grants).toEqual([]);
  });

  it('keeps the verified person stable while the challenge stays fresh', async () => {
    const times = ['2026-10-31T12:00:00Z', '2026-10-31T12:04:00Z'];
    const scenario = createStaffScenario(subject, pool() as never, () => times.shift() as string);
    const first = (await scenario(session)).elevation.consumedChallenge;
    const second = (await scenario(session)).elevation.consumedChallenge;
    expect(first?.personId).toBe('np-alex-rivera');
    expect(second?.personId).toBe(first?.personId);
    expect(first?.expiresAt).toBe('2026-10-31T12:05:00Z');
    expect(second?.expiresAt).toBe('2026-10-31T12:09:00Z');
    expect(second?.purpose).toBe('elevation');
  });

  it('accepts only the restricted loopback role and synthetic object store', () => {
    expect(parseStaffMainConfig(JSON.stringify(valid)).database.user).toBe('practicehub_app');
    for (const database of [
      { ...valid.database, user: 'practicehub' },
      { ...valid.database, host: 'db.example.invalid' },
    ]) {
      expect(() => parseStaffMainConfig(JSON.stringify({ ...valid, database }))).toThrow();
    }
    expect(() =>
      parseStaffMainConfig(JSON.stringify({ ...valid, objectStore: { synthetic: false } })),
    ).toThrow();
  });

  // what_bug_this_catches: a bad object store passed startup and failed at the first document.
  it('refuses an unusable object store before opening a pool', async () => {
    const createPool = vi.fn();
    for (const objectStore of [
      { synthetic: true },
      { ...valid.objectStore, endPoint: 'minio.example.invalid' },
      { ...valid.objectStore, secretKey: '' },
    ]) {
      await expect(
        startStaffJourney({ ...valid, objectStore } as StaffMainConfig, createPool),
      ).rejects.toThrow('object-store configuration');
    }
    expect(createPool).not.toHaveBeenCalled();
  }, 30_000); // The first SDK import is slow on a loaded machine.

  // what_bug_this_catches: JSON.parse messages can quote input that holds the synthetic secrets.
  it('never repeats its input when the configuration is not JSON', () => {
    expect(() => parseStaffMainConfig('{"secretKey":"do-not-print"')).toThrow(
      /^Invalid staff journey configuration\.$/,
    );
  });

  it('writes whole-second UTC', () => {
    expect(wholeSecondNow()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type * as NodeHttp from 'node:http';

const { createServerMock } = vi.hoisted(() => ({ createServerMock: vi.fn() }));
vi.mock('node:http', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeHttp>()),
  createServer: createServerMock,
}));
// No case sends a staff request, so the journey service is never called (see staff-main.test.ts).
vi.mock('./staff-journey.js', () => ({
  createNativeStaffJourneyDependencies: (bindings: unknown) => bindings,
  createStaffJourneyService: () => ({}),
}));

// Loaded here, at collection, so the entry's lazy imports cost nothing inside the test.
import '../../../adapters/minio/src/blob-store.js';
import './portal-intake-member-host.js';
import './activation-admin-host.js';
import { adminSnapshotPath } from './activation-console-synthetic-http.js';
import { startStaffJourney } from './staff-main.js';
import type { StaffMainConfig } from './staff-main.js';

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
const member = {
  sessionId: 'nsn-member-journey-abc',
  binding: 'member-binding-0123456789abcdef0123456789',
  patientState: 'NV',
};

/** A pool that fails the test if the member path ever takes a connection without a cookie. */
const pool = {
  connect: vi.fn(async () => {
    throw new Error('no connection expected');
  }),
};

/** Starts the entry on an in-memory server and sends one loopback GET through its listener. */
async function statusOf(config: StaffMainConfig, target: string): Promise<number> {
  const server = Object.assign(new EventEmitter(), {
    listening: false,
    requestTimeout: 0,
    headersTimeout: 0,
    maxHeadersCount: 0,
    listen() {
      server.listening = true;
      server.emit('listening');
      return server;
    },
  });
  createServerMock.mockReturnValue(server);
  await startStaffJourney(config, () => pool);
  const listener = createServerMock.mock.lastCall?.[0] as (
    incoming: unknown,
    outgoing: unknown,
  ) => void;
  return new Promise<number>((resolve) => {
    let status = 0;
    listener(
      {
        socket: { remoteAddress: '127.0.0.1' },
        method: 'GET',
        url: target,
        headers: { host: `127.0.0.1:${config.port}` },
        async *[Symbol.asyncIterator]() {},
      },
      {
        headersSent: false,
        writeHead(code: number) {
          status = code;
        },
        end: () => resolve(status),
      },
    );
  });
}

describe('member portal composition in the staff entry', () => {
  const target = '/member/intake?intake=intake-one&patient=np-casey';

  // what_bug_this_catches: the entry accepting a member block and never handing it to the ingress.
  it('answers /member from the member handler only when a member is enrolled', async () => {
    // 401 is the member handler asking for its cookie; 404 is the ingress with no member handler.
    expect(await statusOf({ ...valid, member }, target)).toBe(401);
    expect(await statusOf(valid, target)).toBe(404);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe('activation administrator composition in the staff entry', () => {
  const activationAdmin = {
    admin: {
      sessionId: 'nsn-admin-journey-abc',
      personId: 'np-riley-chen',
      accountId: 'nsa-riley-chen',
    },
    ordinaryStaff: { personId: 'np-morgan-lee', accountId: 'nsa-morgan-lee' },
    cookie: 'a'.repeat(64),
    csrf: 'b'.repeat(64),
    catalog: [
      {
        tenantId: 'northwind-synthetic',
        capabilityId: 'documents.intake',
        targetState: 'simulated',
        scope: {},
        id: 'receipt',
        validity: 'valid',
        payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt' },
      },
    ],
    suggested: { approvalIds: [], evidenceIds: ['receipt'] },
    rollbackRef: 'synthetic:rollback',
  } as const;

  // what_bug_this_catches: the entry accepting an admin block and never handing it to the ingress.
  it('answers the admin snapshot path from the admin handler only when one is enrolled', async () => {
    // 401 is the admin handler asking for its cookie; 404 is the ingress with no admin handler.
    expect(await statusOf({ ...valid, activationAdmin }, adminSnapshotPath)).toBe(401);
    expect(await statusOf(valid, adminSnapshotPath)).toBe(404);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

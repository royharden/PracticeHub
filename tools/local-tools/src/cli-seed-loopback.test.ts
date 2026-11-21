import { afterEach, expect, it, vi } from 'vitest';
import type * as Fs from 'node:fs';
import type * as Migrations from './migrations.js';

// what_bug_this_catches: loopback seeding used to execute bootstrap, all
// migrations and earlier seeds before refusing an invalid final seed. All I/O
// and ownership below is mocked; this suite creates/deletes no fixture files.
const state = vi.hoisted(() => ({
  badLast: false,
  missingLast: false,
  badMigration: false,
  reads: [] as string[],
  ownerOptions: undefined as unknown,
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof Fs>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const path = String(args[0]).replaceAll('\\', '/');
      if (path.includes('/infra/postgres/') && path.endsWith('.sql')) {
        state.reads.push(path);
        if (path.endsWith('/029-breach-case-seed.sql')) {
          if (state.missingLast) throw new Error('synthetic missing last seed');
          if (state.badLast) return String.raw`SELECT 1; \connect foreign`;
        }
        return 'SELECT 1;';
      }
      return actual.readFileSync(...args);
    },
  };
});
vi.mock('./lane-observation-context.js', () => ({
  withLaneObservationContext: async (options: unknown, operation: () => Promise<void>) => {
    state.ownerOptions = options;
    return operation();
  },
  laneObservationOwnerState: () => ({ active: false, workers: 0 }),
  observeLaneSourcesSync: vi.fn(),
}));
vi.mock('./migrations.js', async (original) => {
  const actual = await original<typeof Migrations>();
  return {
    ...actual,
    createDockerMigrationTransport: () => ({ execute: vi.fn() }),
    discoverMigrations: () => [
      {
        path: 'modules/synthetic/migrations/0001-test.sql',
        bytes: Buffer.from(
          state.badMigration ? String.raw`SELECT 2; \connect foreign` : 'SELECT 2;',
        ),
      },
    ],
  };
});
import { createLocalCli } from './cli.js';

function transport() {
  return vi.fn((): never => {
    throw new Error('Refused path unexpectedly reached the process transport');
  });
}

afterEach(() => {
  state.badLast = false;
  state.missingLast = false;
  state.badMigration = false;
  state.reads.length = 0;
  state.ownerOptions = undefined;
  vi.restoreAllMocks();
});
it('refuses an invalid final seed before even the first Docker discovery command', async () => {
  state.badLast = true;
  const processCall = transport();
  await expect(createLocalCli(processCall).main(['seed', '127.0.0.1:21712'])).rejects.toThrow(
    /psql/,
  );
  expect(processCall.mock.calls.length).toBe(0);
  expect(state.reads.at(-1)).toMatch(/029-breach-case-seed.sql$/);
});
it('refuses a missing final seed before any command or SQL', async () => {
  state.missingLast = true;
  const processCall = transport();
  await expect(createLocalCli(processCall).main(['seed', '127.0.0.1:21712'])).rejects.toThrow(
    /missing last seed/,
  );
  expect(processCall.mock.calls.length).toBe(0);
});
it('refuses malformed migration input before any command or SQL', async () => {
  state.badMigration = true;
  const processCall = transport();
  await expect(createLocalCli(processCall).main(['seed', '127.0.0.1:21712'])).rejects.toThrow(
    /psql/,
  );
  expect(processCall.mock.calls.length).toBe(0);
});
it('validates the entire healthy batch but refuses bare-port replay before discovery or SQL', async () => {
  // what_bug_this_catches: a selected port previously authorized raw historical
  // replay without admission, a journal, final catalog proof or a total horizon.
  const processCall = transport();
  await expect(createLocalCli(processCall).main(['seed', '127.0.0.1:21712'])).rejects.toThrow(
    /supervised journal replay.*authoritative command\/cleanup horizon/,
  );
  expect(state.reads.at(-1)).toMatch(/029-breach-case-seed.sql$/);
  expect(processCall).not.toHaveBeenCalled();
});
it('refuses loopback teardown explicitly before source reads or commands', async () => {
  const processCall = transport();
  await expect(
    createLocalCli(processCall).main(['seed', 'teardown', '127.0.0.1:21712']),
  ).rejects.toThrow(/teardown refused.*deletion effects/);
  expect(state.reads).toHaveLength(0);
  expect(processCall).not.toHaveBeenCalled();
  // what_bug_this_catches: phaseBound accepts a reverted cli.ts bound, and the
  // expiry then returns only under load.
  expect(state.ownerOptions).toMatchObject({
    workers: 4,
    readinessFailureMs: 10000,
    observationFailureMs: 1000,
    shutdownFailureMs: 1000,
  });
});
it.each([20178, 20179, 55490])(
  'refuses retained port %s before source reads or process calls',
  async (port) => {
    const processCall = transport();
    await expect(createLocalCli(processCall).main(['seed', `127.0.0.1:${port}`])).rejects.toThrow(
      /retained database port/,
    );
    expect(state.reads).toHaveLength(0);
    expect(processCall.mock.calls.length).toBe(0);
  },
);

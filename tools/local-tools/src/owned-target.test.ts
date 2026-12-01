import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { dispatchLocalCli, isOwnedLocalAction } from './cli.js';
import type { ExecutionResult } from './migrations.js';
import {
  createOwnedCli,
  loadOwnedTarget,
  validateOwnedTarget,
  type OwnedRunOptions,
} from './owned-target.js';

type Json = Record<string, unknown>;
interface Edit {
  readonly on: 'config' | 'claim' | 'project' | 'root';
  readonly path?: readonly string[];
  readonly value?: unknown;
  readonly delete?: boolean;
}
interface Case {
  readonly name: string;
  readonly edits: readonly Edit[];
  readonly message: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const table = JSON.parse(
  readFileSync(join(here, '../../scripts/local-staff/ownership-cases.json'), 'utf8'),
) as { base: { config: Json; claim: Json; project: Json }; cases: Case[] };

const scratch: string[] = [];
function temp(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `ph-owned-${name}-`)));
  scratch.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const sha = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function applyEdit(subject: Json, edit: Edit): void {
  const path = edit.path ?? [];
  let node = subject;
  for (const key of path.slice(0, -1)) node = node[key] as Json;
  const last = path.at(-1) ?? '';
  if (edit.delete) Reflect.deleteProperty(node, last);
  else node[last] = edit.value;
}

/** The suite fills the machine-specific fields first; a row's edits are applied afterwards. */
function baseInputs(root: string, runtimeDir: string) {
  const config = clone(table.base.config);
  config['sourceRoot'] = root;
  config['runtimeDir'] = runtimeDir;
  config['tools'] = {
    docker: process.execPath,
    compose: process.execPath,
    python: process.execPath,
    portsScript: process.execPath,
    pnpm: process.execPath,
  };
  const claim = clone(table.base.claim);
  (claim['owner'] as Json)['cwd'] = root;
  return { config, claim, project: clone(table.base.project), root };
}

function edited(inputs: ReturnType<typeof baseInputs>, edits: readonly Edit[]) {
  let root = inputs.root;
  for (const edit of edits) {
    if (edit.on === 'root') root = String(edit.value);
    else applyEdit(inputs[edit.on], edit);
  }
  return { ...inputs, root };
}

describe('shared ownership case table', () => {
  const root = temp('rules-root');
  const runtimeDir = temp('rules-runtime');

  it('owned loopback target accepted; labels use the claim owner id, or the callsign without one', () => {
    const withId = baseInputs(root, runtimeDir);
    const target = validateOwnedTarget(withId.config, withId.claim, withId.project, root);
    expect(target.ownerId).toBe('0203');
    expect(target.project).toBe('ph-paired-dl01-staff');
    expect(target.ports.db).toBe(20010);
    expect(target.gateway).toBe('10.245.100.1');
    const withoutId = baseInputs(root, runtimeDir);
    (withoutId.claim['owner'] as Json)['id'] = null;
    expect(
      validateOwnedTarget(withoutId.config, withoutId.claim, withoutId.project, root).ownerId,
    ).toBe('PracticeHub-Test');
  });

  it('a target file that still carries sessionId is accepted and the value is ignored', () => {
    const inputs = baseInputs(root, runtimeDir);
    inputs.config['sessionId'] = 'pilot:someone-else';
    expect(validateOwnedTarget(inputs.config, inputs.claim, inputs.project, root).owner).toBe(
      'PracticeHub-Test',
    );
  });

  it('the table carries every row the work package names', () => {
    const names = table.cases.map((row) => row.name);
    for (const name of [
      'refuses a claim held by a foreign owner',
      'refuses a claim made from a foreign source root',
      'refuses a launcher running from a foreign source root',
      'refuses a non-loopback claim',
      'refuses a port outside the ph block',
      'refuses a duplicate port',
      'refuses a held claim',
      'refuses a quarantined claim',
      'refuses a released claim',
      'refuses a claim without a named owner',
      'refuses a legacy claim',
      'refuses an unbounded run time',
      'refuses missing tools',
      'refuses an unsafe instance name',
      'refuses empty source pins',
    ])
      expect(names).toContain(name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(table.cases)('$name', (row) => {
    const inputs = edited(baseInputs(root, runtimeDir), row.edits);
    let message = '';
    try {
      validateOwnedTarget(inputs.config, inputs.claim, inputs.project, inputs.root);
    } catch (error) {
      message = (error as Error).message;
    }
    // Each row refuses for its own reason, not because of an earlier failure.
    expect(message).toContain(row.message);
  });
});

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: OwnedRunOptions;
}

const seedPaths = ['infra/postgres/init/002-seed.sql', 'infra/postgres/seed/003-tenancy-seed.sql'];
const migrationPath = 'modules/alpha/migrations/0001-alpha.sql';

interface FixtureOptions {
  readonly claimEdits?: readonly Edit[];
  readonly configEdits?: readonly Edit[];
  readonly writeClaim?: boolean;
  readonly container?: (item: Json) => void;
  /** The container does not exist until `compose up` has run. */
  readonly containerAbsentUntilUp?: boolean;
  readonly portsStatus?: number;
  readonly afterPins?: (root: string) => void;
  readonly pins?: (pins: Record<string, string>) => void;
  readonly env?: Record<string, string>;
  readonly onCall?: (call: Call, clock: { now: number }) => void;
}

function fixture(options: FixtureOptions = {}) {
  const root = temp('root');
  const runtimeDir = temp('runtime');
  const ledgerDir = temp('ledger');
  const files: Record<string, string> = {
    'compose.yaml': 'services: {}\n',
    'compose.staff-local.yaml': 'services: {}\n',
    [migrationPath]: 'CREATE TABLE alpha_owned_fixture (id integer);\n',
    'infra/postgres/init/001-bootstrap.sql': 'SELECT 1;\n',
    'infra/postgres/init/002-seed.sql': 'SELECT 2;\n',
    'infra/postgres/seed/003-tenancy-seed.sql': 'SELECT 3;\n',
  };
  const pins: Record<string, string> = {};
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    pins[path] = sha(content);
  }
  options.pins?.(pins);
  const inputs = baseInputs(root, runtimeDir);
  inputs.config['sourcePins'] = pins;
  for (const edit of options.configEdits ?? []) applyEdit(inputs.config, edit);
  for (const edit of options.claimEdits ?? []) applyEdit(inputs.claim, edit);
  const targetPath = join(runtimeDir, 'target.json');
  writeFileSync(targetPath, JSON.stringify(inputs.config));
  mkdirSync(join(ledgerDir, 'instances'), { recursive: true });
  mkdirSync(join(ledgerDir, 'projects'), { recursive: true });
  writeFileSync(join(ledgerDir, 'projects', 'ph.json'), JSON.stringify(inputs.project));
  if (options.writeClaim !== false)
    writeFileSync(
      join(ledgerDir, 'instances', 'ph--paired-dl01-staff.json'),
      JSON.stringify(inputs.claim),
    );
  options.afterPins?.(root);

  const project = 'ph-paired-dl01-staff';
  const container: Json = {
    Config: {
      Labels: {
        'agentports.project': 'ph',
        'agentports.instance': 'paired-dl01-staff',
        'agentports.owner': '0203',
        'com.docker.compose.project': project,
        'com.docker.compose.service': 'app-postgres',
      },
    },
    HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '20010' }] } },
    Mounts: [
      {
        Type: 'volume',
        Name: `${project}_app-postgres-data`,
        Destination: '/var/lib/postgresql/data',
        RW: true,
      },
      {
        Type: 'bind',
        Source: join(root, 'infra/postgres/init'),
        Destination: '/docker-entrypoint-initdb.d',
        RW: false,
      },
    ],
    State: { Running: true },
  };
  options.container?.(container);

  const calls: Call[] = [];
  const lines: string[] = [];
  const clock = { now: 1_000_000 };
  let started = false;
  const ok = (stdout = ''): ExecutionResult => ({ status: 0, stdout, stderr: '' });
  const run = (
    command: string,
    args: readonly string[],
    runOptions: OwnedRunOptions,
  ): Promise<ExecutionResult> => {
    const call = { command, args: [...args], options: runOptions };
    calls.push(call);
    options.onCall?.(call, clock);
    if (args[1] === 'check')
      return Promise.resolve({ status: options.portsStatus ?? 0, stdout: '', stderr: 'CONFLICT' });
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (options.containerAbsentUntilUp && !started)
        return Promise.resolve({ status: 1, stdout: '[]', stderr: 'No such container' });
      return Promise.resolve(ok(JSON.stringify([container])));
    }
    if (args[0] === 'volume' && args[1] === 'inspect')
      return Promise.resolve({ status: 1, stdout: '[]', stderr: 'no such volume' });
    if (args[0] === 'image' && args[1] === 'inspect') return Promise.resolve(ok('[{}]'));
    if (args.includes('config'))
      return Promise.resolve(
        ok(JSON.stringify({ services: { 'app-postgres': { image: 'postgres@sha256:pinned' } } })),
      );
    if (args.includes('up')) {
      started = true;
      return Promise.resolve(ok());
    }
    if (args.includes('psql')) {
      const sql = String(runOptions.input ?? '');
      const marker = /PH_MIGRATIONS_[0-9a-f-]+/.exec(sql)?.[0];
      const manifest = /\|([a-f0-9]{64})' FROM local_migrations\.applied/.exec(sql)?.[1];
      return Promise.resolve(ok(marker && manifest ? `${marker}|1|0|${manifest}\n` : ''));
    }
    return Promise.resolve(ok('vitest summary: 3 passed\n'));
  };
  const cli = createOwnedCli({
    env: { PRACTICEHUB_LOCAL_TARGET: targetPath, ...options.env },
    root,
    seedPaths,
    run,
    ledgerDir,
    now: () => clock.now,
    log: (line) => lines.push(line),
  });
  const sqlCalls = (): Call[] =>
    calls.filter((call) => call.args.includes('exec') || call.args.includes('psql'));
  return { cli, calls, lines, root, runtimeDir, ledgerDir, targetPath, clock, sqlCalls };
}

describe('owned-target commands refuse before any effect', () => {
  it('migrate refuses with no owned target and issues no command', async () => {
    for (const argv of [
      ['migrate'],
      ['seed'],
      ['up'],
      ['provision'],
      ['test-db', '@practicehub/x'],
    ]) {
      const calls: unknown[] = [];
      await expect(
        dispatchLocalCli(
          argv,
          {},
          {
            run: (...call) => {
              calls.push(call);
              return Promise.resolve({ status: 0, stdout: '', stderr: '' });
            },
          },
        ),
      ).rejects.toThrow(/^Owned local target required/);
      expect(calls).toEqual([]);
    }
  });

  it('the pinned lane variables are never a fallback: with them alone, or combined, migrate refuses', async () => {
    const calls: unknown[] = [];
    const run = (...call: unknown[]): Promise<ExecutionResult> => {
      calls.push(call);
      return Promise.resolve({ status: 0, stdout: '', stderr: '' });
    };
    const lane = { PRACTICEHUB_LANE_PATH: 'C:/lane.json', PRACTICEHUB_LANE_SHA256: 'a'.repeat(64) };
    await expect(dispatchLocalCli(['migrate'], lane, { run })).rejects.toThrow(
      /^Owned local target required/,
    );
    const f = fixture();
    await expect(
      dispatchLocalCli(['migrate'], { ...lane, PRACTICEHUB_LOCAL_TARGET: f.targetPath }, { run }),
    ).rejects.toThrow(/cannot be combined with PRACTICEHUB_LANE_PATH, PRACTICEHUB_LANE_SHA256/);
    expect(calls).toEqual([]);
  });

  it('bare-port seed and teardown, test, sim, down and reset stay on their existing routes', () => {
    expect(isOwnedLocalAction(['seed'])).toBe(true);
    expect(isOwnedLocalAction(['seed', '127.0.0.1:21712'])).toBe(false);
    expect(isOwnedLocalAction(['seed', 'teardown', '127.0.0.1:21712'])).toBe(false);
    for (const action of ['doctor', 'test', 'sim', 'down', 'reset'])
      expect(isOwnedLocalAction([action])).toBe(false);
  });

  const claimRefusals: [string, readonly Edit[], RegExp][] = [
    [
      'migrate refuses a foreign owner',
      [{ on: 'claim', path: ['owner', 'callsign'], value: 'PracticeHub-Other' }],
      /foreign owner\/source/,
    ],
    [
      'migrate refuses a foreign source root',
      [{ on: 'claim', path: ['owner', 'cwd'], value: 'C:/elsewhere/other-checkout' }],
      /foreign owner\/source/,
    ],
    [
      'migrate refuses a non-loopback claim',
      [{ on: 'claim', path: ['bind'], value: '0.0.0.0' }],
      /loopback claim required/,
    ],
    [
      'migrate refuses a port outside the claim',
      [{ on: 'claim', path: ['ports', 'db'], value: 20130 }],
      /invalid, duplicate or foreign port/,
    ],
    [
      'migrate refuses a held claim',
      [{ on: 'claim', path: ['status'], value: 'held' }],
      /held, unknown or released/,
    ],
  ];
  it.each(claimRefusals)('%s', async (_name, claimEdits, pattern) => {
    for (const argv of [['migrate'], ['seed'], ['up'], ['test-db', '@practicehub/scheduling']]) {
      const f = fixture({ claimEdits });
      await expect(f.cli.main(argv)).rejects.toThrow(pattern);
      expect(f.calls).toEqual([]);
    }
  });

  it('migrate refuses a checkout other than the one the claim was made from', async () => {
    const f = fixture();
    const elsewhere = temp('elsewhere');
    const cli = createOwnedCli({
      env: { PRACTICEHUB_LOCAL_TARGET: f.targetPath },
      root: elsewhere,
      seedPaths,
      run: () => Promise.reject(new Error('must not spawn')),
      ledgerDir: f.ledgerDir,
    });
    await expect(cli.main(['migrate'])).rejects.toThrow(/foreign source root/);
  });

  it('migrate refuses no claim at all', async () => {
    const f = fixture({ writeClaim: false });
    await expect(f.cli.main(['migrate'])).rejects.toThrow(
      /no agent-ports claim for ph\/paired-dl01-staff/,
    );
    expect(f.calls).toEqual([]);
    expect(() => loadOwnedTarget(f.targetPath, f.root, f.ledgerDir)).toThrow(
      /no agent-ports claim/,
    );
  });

  it('the ledger directory cannot be chosen by the target file or the environment', async () => {
    // The real ledger has no claim for this instance name, so only an injected ledger could pass.
    const f = fixture({
      configEdits: [
        { on: 'config', path: ['instance'], value: 'owned-target-test-no-such-claim' },
        { on: 'config', path: ['ledgerDir'], value: 'IGNORED' },
      ],
    });
    const config = JSON.parse(readFileSync(f.targetPath, 'utf8')) as Json;
    config['ledgerDir'] = f.ledgerDir;
    writeFileSync(f.targetPath, JSON.stringify(config));
    const cli = createOwnedCli({
      env: {
        PRACTICEHUB_LOCAL_TARGET: f.targetPath,
        PRACTICEHUB_LEDGER_DIR: f.ledgerDir,
        AGENT_PORTS_HOME: f.ledgerDir,
      },
      root: f.root,
      seedPaths,
      run: () => Promise.reject(new Error('must not spawn')),
    });
    await expect(cli.main(['migrate'])).rejects.toThrow(/no agent-ports claim/);
  });

  const containerRefusals: [string, (item: Json) => void, RegExp][] = [
    [
      'migrate refuses a database container without the owner labels',
      (item) => {
        (item['Config'] as Json)['Labels'] = {
          'com.docker.compose.project': 'ph-paired-dl01-staff',
          'com.docker.compose.service': 'app-postgres',
        };
      },
      /lacks this target's owner labels/,
    ],
    [
      'migrate refuses a database container labelled for another owner',
      (item) => {
        ((item['Config'] as Json)['Labels'] as Json)['agentports.owner'] = '0999';
      },
      /lacks this target's owner labels/,
    ],
    [
      'migrate refuses a database container published on another host address',
      (item) => {
        (item['HostConfig'] as Json)['PortBindings'] = {
          '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '20010' }],
        };
      },
      /published on another host address/,
    ],
    [
      'migrate refuses a database container published on a port other than the claimed db port',
      (item) => {
        (item['HostConfig'] as Json)['PortBindings'] = {
          '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55432' }],
        };
      },
      /port other than the claimed db port/,
    ],
    [
      "migrate refuses a database container mounting a volume that is not the project's own",
      (item) => {
        ((item['Mounts'] as Json[])[0] as Json)['Name'] = 'practicehub_app-postgres-data';
      },
      /volume that is not the project's own/,
    ],
    [
      'migrate refuses a database container whose data directory is a bind mount',
      (item) => {
        (item['Mounts'] as Json[])[0] = {
          Type: 'bind',
          Source: 'C:/somewhere/pgdata',
          Destination: '/var/lib/postgresql/data',
          RW: true,
        };
      },
      /volume that is not the project's own/,
    ],
    [
      'migrate refuses a database container with an extra mount',
      (item) => {
        (item['Mounts'] as Json[]).push({ Type: 'volume', Name: 'other', Destination: '/x' });
      },
      /volume that is not the project's own/,
    ],
    [
      'migrate refuses a database container whose init directory is mounted writable',
      (item) => {
        ((item['Mounts'] as Json[])[1] as Json)['RW'] = true;
      },
      /volume that is not the project's own/,
    ],
    [
      'migrate refuses a database container that publishes a second port besides 5432/tcp',
      (item) => {
        ((item['HostConfig'] as Json)['PortBindings'] as Json)['8080/tcp'] = [
          { HostIp: '127.0.0.1', HostPort: '20015' },
        ];
      },
      /publish exactly one port/,
    ],
    [
      'migrate refuses a database container that is not running',
      (item) => {
        (item['State'] as Json)['Running'] = false;
      },
      /not running/,
    ],
  ];
  it.each(containerRefusals)('%s', async (_name, container, pattern) => {
    for (const argv of [['migrate'], ['seed'], ['test-db', '@practicehub/scheduling']]) {
      const f = fixture({ container });
      await expect(f.cli.main(argv)).rejects.toThrow(pattern);
      expect(f.sqlCalls()).toEqual([]);
      expect(f.calls.some((call) => call.args.includes('test:db'))).toBe(false);
    }
  });

  it('migrate refuses when there is no database container, and does not start one', async () => {
    const f = fixture({ containerAbsentUntilUp: true });
    await expect(f.cli.main(['migrate'])).rejects.toThrow(/not found; start it with local:up/);
    expect(f.sqlCalls()).toEqual([]);
    expect(f.calls.some((call) => call.args.includes('up'))).toBe(false);
  });

  it('migrate refuses when ports.py check does not exit 0', async () => {
    const f = fixture({ portsStatus: 3 });
    await expect(f.cli.main(['migrate'])).rejects.toThrow(/live agent-ports check failed/);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.args).toEqual([process.execPath, 'check', 'ph/paired-dl01-staff']);
  });

  it('migrate refuses an unpinned or changed migration file before any SQL', async () => {
    const unpinned = fixture({
      pins: (pins) => {
        Reflect.deleteProperty(pins, migrationPath);
      },
    });
    await expect(unpinned.cli.main(['migrate'])).rejects.toThrow(
      `approved source pin missing: ${migrationPath}`,
    );
    expect(unpinned.calls).toEqual([]);

    const changed = fixture({
      afterPins: (root) => {
        writeFileSync(join(root, migrationPath), 'CREATE TABLE changed_after_pin (id integer);\n');
      },
    });
    await expect(changed.cli.main(['migrate'])).rejects.toThrow(
      `approved source pin mismatch: ${migrationPath}`,
    );
    expect(changed.calls).toEqual([]);

    const seedChanged = fixture({
      afterPins: (root) => {
        writeFileSync(join(root, seedPaths[1] ?? ''), 'SELECT 99;\n');
      },
    });
    await expect(seedChanged.cli.main(['seed'])).rejects.toThrow(/approved source pin mismatch/);
    expect(seedChanged.calls).toEqual([]);

    const extraInit = fixture({
      afterPins: (root) => {
        writeFileSync(join(root, 'infra/postgres/init/000-unpinned.sql'), 'SELECT 0;\n');
      },
    });
    await expect(extraInit.cli.main(['up'])).rejects.toThrow(
      'approved source pin missing: infra/postgres/init/000-unpinned.sql',
    );
    expect(extraInit.calls).toEqual([]);
  });

  it('migrate refuses a migration changed between the first check and the SQL', async () => {
    const f = fixture({
      onCall: (call) => {
        if (call.args[0] === 'container')
          writeFileSync(join(f.root, migrationPath), 'CREATE TABLE swapped (id integer);\n');
      },
    });
    await expect(f.cli.main(['migrate'])).rejects.toThrow(/approved source pin mismatch/);
    expect(f.sqlCalls()).toEqual([]);
  });
});

describe('owned-target commands act only on the owned database', () => {
  it('migrate runs the ownership steps in order and prints the journal line', async () => {
    const f = fixture();
    await f.cli.main(['migrate']);
    expect(f.calls.map((call) => call.args.slice(0, 2).join(' '))).toEqual([
      `${process.execPath} check`,
      'container inspect',
      expect.stringContaining('--env-file'),
    ]);
    const psql = f.sqlCalls();
    expect(psql).toHaveLength(1);
    expect(psql[0]?.args.slice(0, 18)).toEqual([
      '--env-file',
      join(f.runtimeDir, 'compose.env'),
      '-p',
      'ph-paired-dl01-staff',
      '--project-directory',
      f.root,
      '-f',
      join(f.root, 'compose.yaml'),
      '-f',
      join(f.root, 'compose.staff-local.yaml'),
      'exec',
      '-T',
      'app-postgres',
      'psql',
      '-U',
      'practicehub',
      '-d',
      'practicehub',
    ]);
    expect(String(psql[0]?.options.input)).toContain('alpha_owned_fixture');
    expect(f.lines.join('\n')).toMatch(
      /^migrations applied=1 skipped=0 total=1 manifest=[a-f0-9]{64}$/,
    );
    expect(f.calls.every((call) => call.options.cwd === f.root)).toBe(true);
  });

  it('seed migrates first and then applies the fixed seed list in order', async () => {
    const f = fixture();
    await f.cli.main(['seed']);
    const inputs = f.sqlCalls().map((call) => String(call.options.input));
    expect(inputs).toHaveLength(3);
    expect(inputs[0]).toContain('alpha_owned_fixture');
    expect(inputs.slice(1)).toEqual(['SELECT 2;\n', 'SELECT 3;\n']);
    expect(f.lines.slice(1)).toEqual(seedPaths.map((path) => `seeded ${path}`));
  });

  it('up starts only app-postgres with --pull never and --no-build', async () => {
    const f = fixture({ containerAbsentUntilUp: true });
    await f.cli.main(['up']);
    const ups = f.calls.filter((call) => call.args.includes('up'));
    expect(ups).toHaveLength(1);
    expect(ups[0]?.args.slice(10)).toEqual([
      'up',
      '--detach',
      '--pull',
      'never',
      '--no-build',
      '--wait',
      '--wait-timeout',
      '90',
      '--no-recreate',
      'app-postgres',
    ]);
    expect(f.calls.flatMap((call) => call.args)).not.toContain('minio');
    expect(f.calls.some((call) => call.args.includes('pull') || call.args.includes('build'))).toBe(
      false,
    );
    expect(f.sqlCalls()).toEqual([]);
    // The image must already be installed, and the started container is inspected afterwards.
    const order = f.calls.map((call) =>
      call.args.find((arg) => /^(image|up|container)$/.test(arg)),
    );
    expect(order.filter(Boolean)).toEqual(['image', 'container', 'up', 'container']);
    expect(f.lines).toEqual(['up project=ph-paired-dl01-staff db=127.0.0.1:20010 owner=0203']);
  });

  it('up refuses a retained container that is not its own, without starting anything', async () => {
    const f = fixture({
      container: (item) => {
        ((item['Config'] as Json)['Labels'] as Json)['agentports.instance'] = 'someone-else';
      },
    });
    await expect(f.cli.main(['up'])).rejects.toThrow(/lacks this target's owner labels/);
    expect(f.calls.some((call) => call.args.includes('up'))).toBe(false);
  });

  it("test-db sets PRACTICEHUB_DB_HOST to 127.0.0.1 and PRACTICEHUB_DB_PORT to the claimed db port, whatever the caller's environment says", async () => {
    const f = fixture({
      env: {
        PRACTICEHUB_DB_HOST: '10.0.0.9',
        PRACTICEHUB_DB_PORT: '55432',
        DOCKER_HOST: 'tcp://10.0.0.9:2375',
        DOCKER_CONTEXT: 'remote',
        COMPOSE_FILE: 'C:/other/compose.yaml',
        OWNED_TARGET_TEST_SENTINEL: 'must-not-reach-children',
      },
    });
    await f.cli.main(['test-db', '@practicehub/scheduling']);
    const test = f.calls.find((call) => call.args.includes('test:db'));
    expect(test?.command).toBe(process.execPath);
    expect(test?.args).toEqual([
      process.execPath,
      '--config.verify-deps-before-run=false',
      '--filter',
      '@practicehub/scheduling',
      'run',
      'test:db',
    ]);
    expect(test?.options.env['PRACTICEHUB_DB_HOST']).toBe('127.0.0.1');
    expect(test?.options.env['PRACTICEHUB_DB_PORT']).toBe('20010');
    for (const call of f.calls) {
      expect(call.options.env['DOCKER_CONTEXT']).toBeUndefined();
      expect(call.options.env['COMPOSE_FILE']).toBeUndefined();
      expect(call.options.env['OWNED_TARGET_TEST_SENTINEL']).toBeUndefined();
      expect(call.options.env['DOCKER_HOST']).not.toContain('10.0.0.9');
    }
    expect(f.lines.at(-1)).toBe(
      'test-db package=@practicehub/scheduling db=127.0.0.1:20010 exit=0',
    );
  });

  it('no owned command ever spawns an install', async () => {
    for (const argv of [['migrate'], ['seed'], ['up'], ['test-db', '@practicehub/scheduling']]) {
      const f = fixture({ containerAbsentUntilUp: argv[0] === 'up' });
      await f.cli.main(argv);
      expect(f.calls.length).toBeGreaterThan(0);
      for (const call of f.calls)
        expect(call.args.some((arg) => /^(install|i|add|update|fetch)$/.test(arg))).toBe(false);
    }
  });

  it('owned commands refuse stray arguments instead of ignoring them', async () => {
    for (const argv of [
      ['seed', '0.0.0.0:5432'],
      ['seed', 'localhost:20010'],
      ['migrate', '127.0.0.1:20010'],
      ['up', 'minio'],
      ['test-db', '@practicehub/scheduling', '@practicehub/comms'],
    ]) {
      const f = fixture();
      await expect(f.cli.main(argv)).rejects.toThrow(
        /takes no further arguments; no commands issued/,
      );
      expect(f.calls).toEqual([]);
    }
  });

  it('test-db refuses a package argument that is not a workspace package name', async () => {
    for (const name of [undefined, 'scheduling', '@practicehub/x --shell', '../x', '@other/x']) {
      const f = fixture();
      await expect(
        f.cli.main(name === undefined ? ['test-db'] : ['test-db', name]),
      ).rejects.toThrow(/usage: test-db/);
      expect(f.calls).toEqual([]);
    }
  });

  it('owned commands stop at maxRunSeconds', async () => {
    const f = fixture({
      onCall: (call, clock) => {
        // The migration takes longer than the whole 300 s allowance.
        if (call.args.includes('psql')) clock.now += 301_000;
      },
    });
    await expect(f.cli.main(['seed'])).rejects.toThrow(
      /finite run deadline \(maxRunSeconds\) reached; effect requires inspection/,
    );
    // The migration was issued; no seed followed it, and nothing reported success.
    expect(f.sqlCalls()).toHaveLength(1);
    expect(f.lines.some((line) => line.startsWith('seeded'))).toBe(false);

    const bounded = fixture({
      onCall: (_call, clock) => {
        clock.now += 250_000;
      },
    });
    await expect(bounded.cli.main(['migrate'])).rejects.toThrow(/finite run deadline/);
    // Each call is capped by what is left of the allowance, never the full per-call limit.
    expect(bounded.calls.map((call) => call.options.timeoutMs)).toEqual([110_000, 50_000]);
  });
});

describe('owned-mode sources', () => {
  it('no owned-mode source reads the SoftwareFactory admission or CODEX_THREAD_ID', () => {
    const sources = readdirSync(here).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    expect(sources).toContain('owned-target.ts');
    expect(sources).toContain('cli.ts');
    for (const name of sources)
      expect(readFileSync(join(here, name), 'utf8'), name).not.toMatch(
        /SoftwareFactory|software-factory|admissions[\\/]|CODEX_THREAD_ID/,
      );
    const owned = readFileSync(join(here, 'owned-target.ts'), 'utf8');
    expect(owned).not.toContain('PRACTICEHUB_LANE_');
    expect(owned).not.toContain('PRACTICEHUB_MIGRATION_BINDING_');
    // The only ambient variables the owned route reads.
    expect(
      [...owned.matchAll(/(?:env|ambient)\['([A-Za-z_]+)'\]/g)].map((m) => m[1]).sort(),
    ).toEqual(['COMSPEC', 'PRACTICEHUB_LOCAL_TARGET', 'SystemRoot', 'WINDIR']);
    expect(owned).not.toMatch(/process\.env/);
  });
});

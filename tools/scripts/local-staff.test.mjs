import test from 'node:test';
import process from 'node:process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  validateCaller,
  validateTarget,
  validatePilotTarget,
  verifyPins,
  sanitizedEnvironment,
} from './local-staff/config.mjs';
import { validateRetainedContainer } from './local-staff/resources.mjs';
import { resumeInstance, saveInstanceSettings } from './local-staff/app-only.mjs';

const config = {
  schema: 1,
  synthetic: true,
  sessionId: 'own-session',
  instance: 'paired-dl01-staff',
  owner: '0203_Codex_Test',
  sourceRoot: process.cwd(),
  maxRunSeconds: 300,
  subnet: '10.245.100.0/28',
  tools: {
    docker: process.execPath,
    compose: process.execPath,
    python: process.execPath,
    portsScript: process.execPath,
    pnpm: process.execPath,
  },
  runtimeDir: tmpdir(),
  sourcePins: { 'package.json': 'pin' },
};
const claim = {
  project: 'ph',
  instance: config.instance,
  legacy: false,
  mode: 'slot',
  status: 'reserved',
  owner: { callsign: config.owner, cwd: process.cwd(), id: '0203' },
  bind: '127.0.0.1',
  names: { compose_project: 'ph-paired-dl01-staff' },
  ports: { db: 20010, sim: 20011, web: 20012, console: 20013, signer: 20014 },
};
const project = { code: 'ph', block_start: 20000, block_size: 100 };
const caller = {
  session_id: 'own-session',
  callsign: config.owner,
  actor_id: 'own-builder',
  role: 'DL',
  status: 'admitted',
};
test('R1: reassigning a copied target config session cannot borrow another admitted owner', () => {
  const admission = {
    project_id: 'practicehub',
    source_root: process.cwd(),
    seats: [
      caller,
      {
        session_id: 'other-session',
        callsign: '0204_Other',
        actor_id: 'other-builder',
        role: 'DL',
        status: 'admitted',
      },
    ],
  };
  const actual = validateCaller(admission, 'other-session', process.cwd());
  assert.throws(
    () =>
      validateTarget(
        { ...config, sessionId: 'other-session' },
        claim,
        project,
        'other-session',
        actual,
      ),
    /actual admitted caller/,
  );
  assert.throws(
    () =>
      validateCaller(
        { ...admission, seats: [{ ...caller, role: 'RV' }] },
        'own-session',
        process.cwd(),
      ),
    /builder required/,
  );
});

const image = {
  Id: 'sha256:actual-image',
  Config: {
    Env: ['PATH=/bin', 'PGDATA=/var/lib/postgresql/data'],
    Cmd: ['postgres'],
    Entrypoint: ['docker-entrypoint.sh'],
    User: '',
    WorkingDir: '',
  },
};
const expected = {
  image: 'postgres@sha256:manifest',
  environment: { POSTGRES_DB: 'practicehub' },
  mem_limit: 1073741824,
  ports: [{ target: 5432, protocol: 'tcp', published: '20010' }],
  volumes: [{ type: 'volume', source: 'app-postgres-data', target: '/var/lib/postgresql/data' }],
};
const retained = {
  Image: image.Id,
  Config: {
    Image: expected.image,
    Env: [...image.Config.Env, 'POSTGRES_DB=practicehub'],
    Cmd: image.Config.Cmd,
    Entrypoint: image.Config.Entrypoint,
    User: '',
    WorkingDir: '',
  },
  HostConfig: {
    PidsLimit: 128,
    NanoCpus: 1000000000,
    Memory: 1073741824,
    Privileged: false,
    ReadonlyRootfs: false,
    NetworkMode: 'ph-paired-dl01-staff_default',
    IpcMode: 'private',
    PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '20010' }] },
  },
  NetworkSettings: { Networks: { 'ph-paired-dl01-staff_default': {} } },
  Mounts: [
    {
      Type: 'volume',
      Name: 'ph-paired-dl01-staff_app-postgres-data',
      Destination: '/var/lib/postgresql/data',
      RW: true,
    },
  ],
};
test('owned retained topology accepted', () =>
  validateRetainedContainer(retained, expected, image, { project: 'ph-paired-dl01-staff' }));
test('retained memory cap accepts the string Compose renders and still refuses a different cap', () => {
  const target = { project: 'ph-paired-dl01-staff' };
  validateRetainedContainer(retained, { ...expected, mem_limit: '1073741824' }, image, target);
  assert.throws(
    () =>
      validateRetainedContainer(retained, { ...expected, mem_limit: '536870912' }, image, target),
    /memory cap drift/,
  );
});
for (const [name, mutate] of [
  [
    'R2 extra foreign PGDATA mount',
    (c) => {
      c.Config.Env.push('PGDATA=/foreign-pgdata');
      c.Mounts.push({
        Type: 'volume',
        Name: 'foreign-data',
        Destination: '/foreign-pgdata',
        RW: true,
      });
    },
  ],
  [
    'extra mount without redirect',
    (c) => {
      c.Mounts.push({ Type: 'volume', Name: 'foreign', Destination: '/extra', RW: true });
    },
  ],
  [
    'redirect without extra mount',
    (c) => {
      c.Config.Env.push('PGDATA=/foreign-pgdata');
    },
  ],
  [
    'command redirect',
    (c) => {
      c.Config.Cmd = ['postgres', '-D', '/foreign-pgdata'];
    },
  ],
  [
    'entrypoint drift',
    (c) => {
      c.Config.Entrypoint = ['other'];
    },
  ],
  [
    'actual content drift',
    (c) => {
      c.Image = 'sha256:other';
    },
  ],
  [
    'foreign volume at approved path',
    (c) => {
      c.Mounts[0].Name = 'foreign-data';
    },
  ],
  [
    'extra network',
    (c) => {
      c.NetworkSettings.Networks.other = {};
    },
  ],
  [
    'privileged container',
    (c) => {
      c.HostConfig.Privileged = true;
    },
  ],
])
  test(`retained topology refuses ${name} before SQL`, () => {
    const c = globalThis.structuredClone(retained);
    mutate(c);
    assert.throws(() =>
      validateRetainedContainer(c, expected, image, { project: 'ph-paired-dl01-staff' }),
    );
  });
test('fresh own explicit target accepted; inherited tokens and contexts never reach children', () => {
  const target = validateTarget(config, claim, project, 'own-session', caller);
  process.env.PH_TEST_SECRET_SENTINEL = 'not-for-child';
  const env = sanitizedEnvironment(target, process.execPath);
  assert.equal(env.PH_TEST_SECRET_SENTINEL, undefined);
  assert.equal(env.CODEX_THREAD_ID, undefined);
  assert.equal(env.PH_DB_PORT, '20010');
  delete process.env.PH_TEST_SECRET_SENTINEL;
});
for (const [name, mutate] of [
  [
    'foreign owner',
    (c, l) => {
      l.owner.callsign = 'other';
    },
  ],
  [
    'wrong session',
    (c) => {
      c.sessionId = 'other';
    },
  ],
  [
    'legacy claim',
    (c, l) => {
      l.legacy = true;
    },
  ],
  [
    'held claim',
    (c, l) => {
      l.status = 'held';
    },
  ],
  [
    'foreign PF port',
    (c, l) => {
      l.ports.db = 20130;
    },
  ],
  [
    'duplicate port',
    (c, l) => {
      l.ports.sim = l.ports.db;
    },
  ],
  [
    'public binding',
    (c, l) => {
      l.bind = '0.0.0.0';
    },
  ],
  [
    'unbounded runtime',
    (c) => {
      c.maxRunSeconds = 0;
    },
  ],
  [
    'missing tools',
    (c) => {
      delete c.tools.docker;
    },
  ],
  [
    'wrong source',
    (c, l) => {
      l.owner.cwd = resolve('foreign');
    },
  ],
  [
    'unsafe instance traversal',
    (c) => {
      c.instance = '../other';
    },
  ],
  [
    'implicit source approvals',
    (c) => {
      c.sourcePins = {};
    },
  ],
])
  test(`refuses ${name} before effects`, () => {
    const c = globalThis.structuredClone(config),
      l = globalThis.structuredClone(claim);
    mutate(c, l);
    assert.throws(() => validateTarget(c, l, project, 'own-session', caller));
  });
test('unapproved or modified SQL inputs refuse, with no effects', () => {
  const root = mkdtempSync(join(tmpdir(), 'ph-staff-pins-'));
  try {
    writeFileSync(join(root, 'seed.sql'), 'SELECT 1;');
    const pins = { 'seed.sql': createHash('sha256').update('SELECT 1;').digest('hex') };
    verifyPins(root, pins, ['seed.sql']);
    assert.throws(() => verifyPins(root, pins, ['new-seed.sql']), /pin missing/);
    writeFileSync(join(root, 'seed.sql'), 'SELECT 2;');
    assert.throws(() => verifyPins(root, pins, ['seed.sql']), /pin mismatch/);
  } finally {
    rmSync(root, { recursive: true });
  }
});
test('root launcher refuses missing/invalid config before any build or Docker invocation', () => {
  for (const args of [[], ['--config', 'relative.json'], ['--unknown']]) {
    const result = spawnSync(process.execPath, ['tools/scripts/local-staff.mjs', ...args], {
      cwd: process.cwd(),
      env: { SystemRoot: process.env.SystemRoot },
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /local:staff stopped:/);
    assert.equal(result.stdout, '');
  }
});

// App-only restart: the launcher's whole path between target validation and the app spawn.
const savedSession = 'nsn-staff-journey-0123456789ab';
const composeArgs = ['-p', 'ph-paired-dl01-staff'];
function appOnlyFixture({ running = true, health = 'healthy', sessionRows = '1' } = {}) {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'ph-staff-app-only-'));
  const target = validateTarget({ ...config, runtimeDir }, claim, project, 'own-session', caller);
  const calls = [];
  const run = async (command, args, input) => {
    calls.push({ command, args, input });
    if (args[0] === 'container' && args[1] === 'inspect')
      return {
        status: 0,
        stdout: JSON.stringify([{ State: { Running: running, Health: { Status: health } } }]),
        stderr: '',
      };
    if (args.includes('psql')) return { status: 0, stdout: `${sessionRows}\n`, stderr: '' };
    return { status: 1, stdout: '', stderr: 'unexpected command' };
  };
  const resume = (wrongSigner = true) =>
    resumeInstance({
      target,
      tenantId: 'northwind-synthetic',
      wrongSigner,
      compose: composeArgs,
      run,
    });
  return { runtimeDir, target, calls, resume };
}
test('app-only restart reuses the saved session and makes no Compose start, migration, seed or session write', async () => {
  const { runtimeDir, target, calls, resume } = appOnlyFixture();
  try {
    saveInstanceSettings(target, { sessionId: savedSession, wrongSigner: true });
    const before = readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8');
    assert.equal(await resume(), savedSession);
    // The complete command list: two container reads and one session read. Nothing else runs.
    assert.deepEqual(
      calls.map(({ args }) => args.filter((arg) => !arg.startsWith('--')).join(' ')),
      [
        'container inspect ph-paired-dl01-staff-db',
        'container inspect ph-paired-dl01-staff-sim',
        '-p ph-paired-dl01-staff exec -T app-postgres psql -U practicehub -d practicehub -',
      ],
    );
    for (const { args } of calls)
      for (const word of ['up', 'start', 'restart', 'run', 'create', 'pull', 'install', 'build'])
        assert.ok(!args.includes(word), `app-only issued "${word}"`);
    const sql = calls.filter(({ input }) => input !== undefined).map(({ input }) => input);
    assert.equal(sql.length, 1);
    assert.match(sql[0], /^SELECT count\(\*\) FROM identity\.auth_session\s+WHERE [^;]*;$/);
    assert.ok(sql[0].includes(`session_id = '${savedSession}'`));
    assert.doesNotMatch(sql[0], /INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|COPY|TRUNCATE/i);
    assert.equal(readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8'), before);
    assert.doesNotMatch(before, /password|secret|accessKey/i);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
const saveMatching = (f) =>
  saveInstanceSettings(f.target, { sessionId: savedSession, wrongSigner: true });
for (const [name, arrange, pattern, expectedCalls, state] of [
  ['no earlier fresh setup', () => {}, /needs an earlier fresh setup/, 0],
  [
    'settings saved for another target',
    (f) =>
      saveInstanceSettings(
        { ...f.target, instance: 'other-instance' },
        { sessionId: savedSession, wrongSigner: true },
      ),
    /do not belong to this target/,
    0,
  ],
  [
    'a hand-edited session id',
    (f) => saveInstanceSettings(f.target, { sessionId: "x'; DROP TABLE t; --", wrongSigner: true }),
    /do not belong to this target/,
    0,
  ],
  [
    'a different signer choice',
    (f) => saveInstanceSettings(f.target, { sessionId: savedSession, wrongSigner: false }),
    /use the same choice/,
    0,
  ],
  ['a stopped database container', saveMatching, /app-only starts none/, 1, { running: false }],
  ['an unhealthy container', saveMatching, /not running and healthy/, 1, { health: 'starting' }],
  [
    'a database without the saved session row',
    saveMatching,
    /saved session row not found.*app-only writes none/,
    3,
    { sessionRows: '0' },
  ],
])
  test(`app-only restart refuses ${name} and repairs nothing`, async () => {
    const fixture = appOnlyFixture(state);
    try {
      arrange(fixture);
      await assert.rejects(fixture.resume(), pattern);
      assert.equal(fixture.calls.length, expectedCalls);
      for (const { args, input } of fixture.calls) {
        assert.ok(!args.includes('up') && !args.includes('start'));
        assert.doesNotMatch(input ?? '', /INSERT|UPDATE|DELETE|CREATE/i);
      }
    } finally {
      rmSync(fixture.runtimeDir, { recursive: true });
    }
  });
test('root launcher refuses --app-only with --install before any effect', () => {
  const result = spawnSync(
    process.execPath,
    ['tools/scripts/local-staff.mjs', '--config', 'relative.json', '--app-only', '--install'],
    {
      cwd: process.cwd(),
      env: { SystemRoot: process.env.SystemRoot },
      encoding: 'utf8',
      timeout: 3000,
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /local:staff stopped: --app-only installs and builds nothing/);
  assert.equal(result.stdout, '');
});

// Pilot mode: identity from the agent-ports claim owner. The target names that session itself.
const pilotConfig = { ...config, sessionId: `pilot:${config.owner}` };
test('pilot mode accepts the claim owner own loopback target and labels with id or callsign', () => {
  const target = validatePilotTarget(pilotConfig, claim, project, process.cwd());
  assert.equal(target.pilot, true);
  assert.equal(target.ownerId, '0203');
  const unnamed = globalThis.structuredClone(claim);
  unnamed.owner.id = null;
  assert.equal(
    validatePilotTarget(pilotConfig, unnamed, project, process.cwd()).ownerId,
    config.owner,
  );
});
for (const [name, arrange, pattern] of [
  [
    'a claim held by a foreign owner',
    (c, l) => {
      l.owner.callsign = '0204_Other';
    },
    /exact own session required/,
  ],
  [
    'a foreign owner even when the target names that owner session',
    (c, l) => {
      l.owner.callsign = '0204_Other';
      c.sessionId = 'pilot:0204_Other';
    },
    /foreign owner\/source/,
  ],
  [
    'a claim made from a foreign source root',
    (c, l) => {
      l.owner.cwd = resolve('foreign');
    },
    /foreign owner\/source/,
  ],
  [
    'a launcher running from a foreign source root',
    () => resolve('foreign'),
    /foreign source root/,
  ],
  [
    'a non-loopback claim',
    (c, l) => {
      l.bind = '0.0.0.0';
    },
    /loopback claim required/,
  ],
  [
    'a claim without a named owner',
    (c, l) => {
      l.owner.callsign = '';
    },
    /named owner/,
  ],
  [
    'a target written for an admitted session',
    (c) => {
      c.sessionId = 'own-session';
    },
    /exact own session required/,
  ],
  [
    'a held claim',
    (c, l) => {
      l.status = 'held';
    },
    /held, unknown or released/,
  ],
])
  test(`pilot mode refuses ${name}`, () => {
    const c = globalThis.structuredClone(pilotConfig),
      l = globalThis.structuredClone(claim);
    const root = arrange(c, l) ?? process.cwd();
    assert.throws(() => validatePilotTarget(c, l, project, root), pattern);
  });
test('default mode still refuses without an admission, including a pilot-style session', () => {
  for (const admission of [
    undefined,
    {},
    { project_id: 'practicehub', source_root: process.cwd() },
  ])
    assert.throws(
      () => validateCaller(admission, pilotConfig.sessionId, process.cwd()),
      /trusted project\/session admission required/,
    );
  // A caller that is not the admitted seat cannot use a pilot target through the default path.
  assert.throws(
    () => validateTarget(pilotConfig, claim, project, 'own-session', caller),
    /exact own session required/,
  );
});

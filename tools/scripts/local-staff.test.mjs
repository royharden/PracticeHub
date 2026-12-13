import test from 'node:test';
import process from 'node:process';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  commandLimit,
  loadTarget,
  validateTarget,
  verifyPins,
  sanitizedEnvironment,
} from './local-staff/config.mjs';
import { prepareTarget } from './local-staff/prepare-target.mjs';
import {
  foreignPortHolder,
  portCheckFallsBack,
  validateRetainedContainer,
} from './local-staff/resources.mjs';
import {
  adminSessionInsertSql,
  enrollActivationAdmin,
  enrollMember,
  memberSessionInsertSql,
  newShellConnections,
  openNewSession,
  readInstanceSettings,
  continuesFirstSetup,
  requireEmptyDatabase,
  requireSeedOnlyCapabilityEvents,
  seededCapabilityEventIds,
  requireSetupKind,
  resumeAdminSession,
  resumeInstance,
  resumeMemberSession,
  saveInstanceSettings,
  sessionInsertSql,
  sessionRowsSql,
} from './local-staff/app-only.mjs';

const config = {
  schema: 1,
  synthetic: true,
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
test('foreground stop uses owned close receipts and preserves failure checks', () => {
  const result = spawnSync(
    process.execPath,
    ['tools/scripts/local-staff.mjs', '--proof-control-self-test'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /proof-owned-server selfcheck PASS/);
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
  const target = validateTarget(config, claim, project, process.cwd());
  process.env.PH_TEST_SECRET_SENTINEL = 'not-for-child';
  const env = sanitizedEnvironment(target, process.execPath);
  assert.equal(env.PH_TEST_SECRET_SENTINEL, undefined);
  assert.equal(env.PH_DB_PORT, '20010');
  delete process.env.PH_TEST_SECRET_SENTINEL;
});
// WP-GATE: the shared ownership case table (tools/scripts/local-staff/ownership-cases.json), also
// run by tools/local-tools/src/owned-target.test.ts against its own validator.
const ownership = JSON.parse(
  readFileSync('tools/scripts/local-staff/ownership-cases.json', 'utf8'),
);
const ownershipRoot = process.cwd();
function ownershipInputs(edits = []) {
  const inputs = globalThis.structuredClone(ownership.base);
  Object.assign(inputs.config, {
    sourceRoot: ownershipRoot,
    runtimeDir: tmpdir(),
    tools: {
      docker: process.execPath,
      compose: process.execPath,
      python: process.execPath,
      portsScript: process.execPath,
      pnpm: process.execPath,
    },
  });
  inputs.claim.owner.cwd = ownershipRoot;
  let root = ownershipRoot;
  for (const edit of edits) {
    if (edit.on === 'root') {
      root = edit.value;
      continue;
    }
    let node = inputs[edit.on];
    for (const key of edit.path.slice(0, -1)) node = node[key];
    if (edit.delete) Reflect.deleteProperty(node, edit.path.at(-1));
    else node[edit.path.at(-1)] = edit.value;
  }
  return { ...inputs, root };
}
test('owned loopback target accepted; labels use the claim owner id, or the callsign without one', () => {
  const withId = ownershipInputs();
  const target = validateTarget(withId.config, withId.claim, withId.project, withId.root);
  assert.equal(target.ownerId, '0203');
  assert.equal(target.project, 'ph-paired-dl01-staff');
  assert.equal(target.ports.db, 20010);
  const withoutId = ownershipInputs([{ on: 'claim', path: ['owner', 'id'], value: null }]);
  assert.equal(
    validateTarget(withoutId.config, withoutId.claim, withoutId.project, withoutId.root).ownerId,
    'PracticeHub-Test',
  );
});
test('a target file that still carries sessionId is accepted and the value is ignored', () => {
  const inputs = ownershipInputs([
    { on: 'config', path: ['sessionId'], value: 'pilot:someone-else' },
  ]);
  assert.equal(
    validateTarget(inputs.config, inputs.claim, inputs.project, inputs.root).owner,
    'PracticeHub-Test',
  );
});
test('the ownership table carries every row the work package names, once', () => {
  const names = ownership.cases.map((row) => row.name);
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
    assert.ok(names.includes(name), name);
  assert.equal(new Set(names).size, names.length);
});
for (const row of ownership.cases)
  test(row.name, () => {
    const inputs = ownershipInputs(row.edits);
    // Each row refuses for its own reason, not because of an earlier failure.
    assert.throws(
      () => validateTarget(inputs.config, inputs.claim, inputs.project, inputs.root),
      (error) => error.message.includes(row.message),
    );
  });
test('refuses when there is no claim at all', () => {
  const ledger = mkdtempSync(join(tmpdir(), 'ph-staff-ledger-'));
  try {
    mkdirSync(join(ledger, 'instances'));
    mkdirSync(join(ledger, 'projects'));
    writeFileSync(join(ledger, 'projects', 'ph.json'), JSON.stringify(ownership.base.project));
    const inputs = ownershipInputs();
    const path = join(ledger, 'target.json');
    writeFileSync(path, JSON.stringify(inputs.config));
    assert.throws(
      () => loadTarget(path, inputs.root, { ledger }),
      /no agent-ports claim for ph\/paired-dl01-staff/,
    );
    // With the claim in place the same target loads.
    writeFileSync(
      join(ledger, 'instances', 'ph--paired-dl01-staff.json'),
      JSON.stringify(inputs.claim),
    );
    assert.equal(loadTarget(path, inputs.root, { ledger }).ownerId, '0203');
  } finally {
    rmSync(ledger, { recursive: true });
  }
});
test('preparation pins the committed seed bytes for a fresh owned target', () => {
  const ledger = mkdtempSync(join(tmpdir(), 'ph-prepare-test-'));
  try {
    mkdirSync(join(ledger, 'instances'));
    mkdirSync(join(ledger, 'projects'));
    const runtime = join(ledger, 'private');
    mkdirSync(runtime);
    writeFileSync(join(ledger, 'instances', `ph--${claim.instance}.json`), JSON.stringify(claim));
    writeFileSync(join(ledger, 'projects', 'ph.json'), JSON.stringify(project));
    const values = {
      ...config.tools,
      runtime,
      instance: claim.instance,
      owner: config.owner,
      subnet: config.subnet,
    };
    assert.throws(
      () => prepareTarget({ ...values, owner: 'someone-else' }, process.cwd(), { ledger }),
      /foreign owner/,
    );
    assert.deepEqual(readdirSync(runtime), []);
    const file = prepareTarget(values, process.cwd(), { ledger });
    const target = loadTarget(file, process.cwd(), { ledger });
    assert.equal(target.requireFreshStorage, true);
    assert.equal(
      target.sourcePins['infra/postgres/seed/024-ai-gateway-seed.sql'],
      '0742ce14a7ebd2ecfb2229bafc5d5fa77c639447658a561a929ee63df7141039',
    );
    assert.throws(() => prepareTarget(values, process.cwd(), { ledger }), /must be empty/);
  } finally {
    rmSync(ledger, { recursive: true });
  }
});
test('no launcher source reads the SoftwareFactory admission or CODEX_THREAD_ID', () => {
  const sources = [
    'tools/scripts/local-staff.mjs',
    ...readdirSync('tools/scripts/local-staff')
      .filter((name) => name.endsWith('.mjs') && !name.includes('.test.'))
      .map((name) => `tools/scripts/local-staff/${name}`),
  ];
  assert.ok(sources.length >= 4);
  // `session_id` is matched in any form except a SQL column list or literal: app-only.mjs writes
  // the identity.auth_session column of that name in its SQL.
  for (const path of sources)
    assert.doesNotMatch(
      readFileSync(path, 'utf8'),
      /SoftwareFactory|software-factory|admissions[\\/]|CODEX_THREAD_ID|validateCaller|session_id(?!\s*(=\s*'|,))/,
      path,
    );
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
      timeout: 30000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /local:staff stopped:/);
    assert.equal(result.stdout, '');
  }
});

// App-only restart: the launcher's whole path between target validation and the app spawn.
const savedSession = 'nsn-staff-journey-0123456789ab';
const composeArgs = ['-p', 'ph-paired-dl01-staff'];
function appOnlyFixture({
  running = true,
  health = 'healthy',
  sessionRows = '1',
  insertStatus = 0,
} = {}) {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'ph-staff-app-only-'));
  const target = validateTarget({ ...config, runtimeDir }, claim, project, process.cwd());
  const calls = [];
  const run = async (command, args, input) => {
    calls.push({ command, args, input });
    if (args[0] === 'container' && args[1] === 'inspect')
      return {
        status: 0,
        stdout: JSON.stringify([{ State: { Running: running, Health: { Status: health } } }]),
        stderr: '',
      };
    if (args.includes('psql') && /^(INSERT|BEGIN)/.test(input))
      return { status: insertStatus, stdout: '', stderr: '' };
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
  const shared = {
    target,
    tenantId: 'northwind-synthetic',
    wrongSigner: true,
    compose: composeArgs,
    run,
  };
  const open = (sessionId, memberSessionId, adminSessionId) =>
    openNewSession({ ...shared, sessionId, memberSessionId, adminSessionId });
  const resumeMember = () => resumeMemberSession(shared);
  const resumeAdmin = () => resumeAdminSession(shared);
  return { runtimeDir, target, calls, resume, open, resumeMember, resumeAdmin };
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
      timeout: 30000,
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /local:staff stopped: --app-only installs and builds nothing/);
  assert.equal(result.stdout, '');
});

test('--pilot is accepted and changes nothing', () => {
  const launch = (extra) =>
    spawnSync(
      process.execPath,
      ['tools/scripts/local-staff.mjs', '--config', 'relative.json', ...extra],
      {
        cwd: process.cwd(),
        env: { SystemRoot: process.env.SystemRoot },
        encoding: 'utf8',
        timeout: 30000,
      },
    );
  const plain = launch([]);
  const pilot = launch(['--pilot']);
  assert.equal(plain.status, 1);
  assert.equal(pilot.status, 1);
  assert.match(plain.stderr, /local:staff stopped:/);
  assert.equal(pilot.stderr, plain.stderr);
  assert.equal(pilot.stdout, '--pilot is now the default and has no effect\n');
});
// --app-only --new-session: the same read-only checks, then exactly one session insert.
const newSessionId = 'nsn-staff-journey-ba9876543210';
test('app-only restart with --new-session adds one session row, saves its id and starts nothing', async () => {
  const { runtimeDir, target, calls, resume, open } = appOnlyFixture();
  try {
    saveInstanceSettings(target, { sessionId: savedSession, wrongSigner: true });
    assert.equal(await resume(), savedSession);
    assert.equal(await open(newSessionId), newSessionId);
    assert.deepEqual(
      calls.map(({ args }) => args.filter((arg) => !arg.startsWith('--')).join(' ')),
      [
        'container inspect ph-paired-dl01-staff-db',
        'container inspect ph-paired-dl01-staff-sim',
        '-p ph-paired-dl01-staff exec -T app-postgres psql -U practicehub -d practicehub -',
        '-p ph-paired-dl01-staff exec -T app-postgres psql -U practicehub -d practicehub -',
      ],
    );
    for (const { args } of calls)
      for (const word of ['up', 'start', 'restart', 'run', 'create', 'pull', 'install', 'build'])
        assert.ok(!args.includes(word), `app-only issued "${word}"`);
    const sql = calls.filter(({ input }) => input !== undefined).map(({ input }) => input);
    assert.equal(sql.length, 2);
    assert.match(sql[0], /^SELECT count\(\*\)/);
    // One statement, one row, the new id; the earlier session row is not touched.
    assert.match(sql[1], /^INSERT INTO identity\.auth_session\s[^;]*;$/);
    assert.ok(sql[1].includes(`'northwind-synthetic', '${newSessionId}'`));
    assert.ok(!sql[1].includes(savedSession));
    assert.doesNotMatch(sql[1], /\b(UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|COPY|TRUNCATE)\b/i);
    const saved = JSON.parse(readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8'));
    assert.equal(saved.sessionId, newSessionId);
    assert.equal(saved.wrongSigner, true);
    // The next plain app-only restart reuses the new session.
    assert.equal(await resume(), newSessionId);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('a failed new-session insert saves nothing', async () => {
  const { runtimeDir, target, open } = appOnlyFixture({ insertStatus: 1 });
  try {
    saveInstanceSettings(target, { sessionId: savedSession, wrongSigner: true });
    const before = readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8');
    await assert.rejects(open(newSessionId), /new session insert failed; nothing was saved/);
    assert.equal(readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8'), before);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('a new session id outside the synthetic pattern is refused before any command', async () => {
  const { runtimeDir, calls, open } = appOnlyFixture();
  try {
    await assert.rejects(open("x', 'y'); DROP TABLE t; --"), /invalid synthetic session id/);
    assert.equal(calls.length, 0);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('root launcher refuses --new-session without --app-only before any effect', () => {
  const result = spawnSync(
    process.execPath,
    ['tools/scripts/local-staff.mjs', '--config', 'relative.json', '--new-session'],
    {
      cwd: process.cwd(),
      env: { SystemRoot: process.env.SystemRoot },
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /local:staff stopped: --new-session requires --app-only/);
  assert.equal(result.stdout, '');
});

// --member: one synthetic portal session beside the staff session, and a per-launch cookie value.
const memberSession = 'nsn-member-journey-00112233aabb';
const binding = 'Zm9vYmFyLWJpbmRpbmctdmFsdWUtZm9yLXRlc3RzLW9ubHk';
test('the member session statement enrolls the seeded member as a portal principal, one row', () => {
  const sql = memberSessionInsertSql('northwind-synthetic', memberSession, Date.UTC(2026, 10, 28));
  assert.match(sql, /^INSERT INTO identity\.auth_session\s[^;]*;$/);
  assert.ok(
    sql.includes(
      `('northwind-synthetic', '${memberSession}', 'np-alex-rivera', 'portal', NULL,\n             'nde-alex-phone', 'aal1', 'active', '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z',\n             '2026-11-28T00:00:00.000Z', NULL, true);`,
    ),
  );
  // Never a staff identity, and never the staff id pattern.
  assert.doesNotMatch(sql, /nsa-|'staff'/);
  assert.throws(
    () => memberSessionInsertSql('northwind-synthetic', savedSession),
    /invalid synthetic member session id/,
  );
  assert.throws(
    () => sessionInsertSql('northwind-synthetic', memberSession),
    /invalid synthetic session id/,
  );
});
test('settings without --member carry no member field; with it the id is saved and checked on read', async () => {
  const { runtimeDir, target, resume } = appOnlyFixture();
  try {
    saveInstanceSettings(target, { sessionId: savedSession, wrongSigner: true });
    const path = join(runtimeDir, 'staff-instance.json');
    assert.doesNotMatch(readFileSync(path, 'utf8'), /member/i);
    saveInstanceSettings(target, {
      sessionId: savedSession,
      wrongSigner: true,
      memberSessionId: memberSession,
    });
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).memberSessionId, memberSession);
    assert.equal(await resume(), savedSession);
    saveInstanceSettings(target, {
      sessionId: savedSession,
      wrongSigner: true,
      memberSessionId: "x' OR '1'='1",
    });
    await assert.rejects(resume(), /do not belong to this target/);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('app-only --member reuses the saved member session with one read and no write', async () => {
  const { runtimeDir, target, calls, resumeMember } = appOnlyFixture();
  try {
    saveInstanceSettings(target, {
      sessionId: savedSession,
      wrongSigner: true,
      memberSessionId: memberSession,
    });
    const before = readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8');
    assert.equal(await resumeMember(), memberSession);
    assert.equal(calls.length, 1);
    assert.match(calls[0].input, /^SELECT count\(\*\) FROM identity\.auth_session\s+WHERE [^;]*;$/);
    assert.ok(calls[0].input.includes(`session_id = '${memberSession}'`));
    assert.ok(calls[0].input.includes(`principal = 'portal'`));
    assert.doesNotMatch(calls[0].input, /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i);
    assert.equal(readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8'), before);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('app-only --member refuses a setup that enrolled no member, or a missing member row, and writes nothing', async () => {
  const none = appOnlyFixture();
  const gone = appOnlyFixture({ sessionRows: '0' });
  try {
    saveInstanceSettings(none.target, { sessionId: savedSession, wrongSigner: true });
    await assert.rejects(none.resumeMember(), /no member session; add --new-session/);
    assert.equal(none.calls.length, 0);
    saveInstanceSettings(gone.target, {
      sessionId: savedSession,
      wrongSigner: true,
      memberSessionId: memberSession,
    });
    await assert.rejects(gone.resumeMember(), /saved member session row not found/);
    assert.equal(gone.calls.length, 1);
    assert.doesNotMatch(gone.calls[0].input, /\b(INSERT|UPDATE|DELETE)\b/i);
  } finally {
    rmSync(none.runtimeDir, { recursive: true });
    rmSync(gone.runtimeDir, { recursive: true });
  }
});
test('app-only --new-session --member writes both rows in one transaction and saves both ids', async () => {
  const { runtimeDir, target, calls, open } = appOnlyFixture();
  try {
    saveInstanceSettings(target, { sessionId: savedSession, wrongSigner: true });
    assert.equal(await open(newSessionId, memberSession), newSessionId);
    assert.equal(calls.length, 1);
    const sql = calls[0].input;
    assert.match(sql, /^BEGIN;\nINSERT INTO identity\.auth_session[\s\S]*COMMIT;$/);
    assert.equal(sql.match(/INSERT INTO identity\.auth_session/g).length, 2);
    assert.ok(sql.includes(`'${newSessionId}', 'np-morgan-lee', 'staff'`));
    assert.ok(sql.includes(`'${memberSession}', 'np-alex-rivera', 'portal'`));
    assert.doesNotMatch(sql, /\b(UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|COPY|TRUNCATE)\b/i);
    const saved = JSON.parse(readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8'));
    assert.equal(saved.sessionId, newSessionId);
    assert.equal(saved.memberSessionId, memberSession);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('--new-session without --member keeps an earlier member session saved and inserts one row', async () => {
  const { runtimeDir, target, calls, open } = appOnlyFixture();
  try {
    saveInstanceSettings(target, {
      sessionId: savedSession,
      wrongSigner: true,
      memberSessionId: memberSession,
    });
    await open(newSessionId);
    assert.equal(calls[0].input.match(/INSERT INTO/g).length, 1);
    assert.doesNotMatch(calls[0].input, /portal|BEGIN/);
    const saved = JSON.parse(readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8'));
    assert.equal(saved.sessionId, newSessionId);
    assert.equal(saved.memberSessionId, memberSession);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('member enrollment hands the cookie value over in the private runtime directory only', () => {
  const { runtimeDir, target } = appOnlyFixture();
  try {
    saveInstanceSettings(target, {
      sessionId: savedSession,
      wrongSigner: true,
      memberSessionId: memberSession,
    });
    const { path, member } = enrollMember(target, memberSession, binding);
    assert.deepEqual(member, { sessionId: memberSession, binding, patientState: 'NV' });
    assert.equal(path, join(runtimeDir, 'member-cookie.json'));
    const handed = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(handed.cookie, 'ph_member');
    assert.equal(handed.value, binding);
    assert.match(handed.url, /^http:\/\/127\.0\.0\.1:\d+\/member\/intake$/);
    // The value is in that one file and nowhere in the saved instance settings.
    assert.ok(!readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8').includes(binding));
    assert.throws(() => enrollMember(target, memberSession, 'short'), /invalid member cookie/);
    assert.throws(() => enrollMember(target, savedSession, binding), /invalid synthetic member/);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});

// --activation-admin: a second staff identity with its own session, cookie and CSRF value, on a
// database whose journey capability activation was skipped.
const adminSession = 'nsn-admin-journey-ccddeeff0011';
const adminSecrets = { cookie: 'a'.repeat(64), csrf: 'b'.repeat(64) };
const proofs = JSON.parse(
  readFileSync('tools/scripts/local-staff/activation-admin-catalog.json', 'utf8'),
);
test('the administrator session statement is a different person, account and device from ordinary staff, on the host clock', () => {
  const at = Date.UTC(2026, 10, 28);
  const admin = adminSessionInsertSql('northwind-synthetic', adminSession, at);
  const staff = sessionInsertSql('northwind-synthetic', savedSession, at);
  assert.match(admin, /^INSERT INTO identity\.auth_session\s[^;]*;$/);
  assert.ok(
    admin.includes(
      `('northwind-synthetic', '${adminSession}', 'np-riley-chen', 'staff', 'nsa-riley-chen',\n             'nde-riley-admin-workstation', 'aal2', 'active', '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z',\n             NULL, NULL, true);`,
    ),
  );
  // Host clock literals, never the database clock.
  assert.doesNotMatch(admin, /now\(\)|CURRENT_TIMESTAMP/i);
  assert.ok(staff.includes(`'np-morgan-lee', 'staff', 'nsa-morgan-lee'`));
  assert.doesNotMatch(admin, /morgan/);
  assert.throws(
    () => adminSessionInsertSql('northwind-synthetic', savedSession),
    /invalid synthetic administrator session id/,
  );
});
test('one launch writes all its session rows as one input: a single statement, or one transaction', () => {
  const one = sessionRowsSql('northwind-synthetic', { sessionId: savedSession });
  assert.match(one, /^INSERT INTO identity\.auth_session\s[^;]*;$/);
  const three = sessionRowsSql('northwind-synthetic', {
    sessionId: savedSession,
    memberSessionId: memberSession,
    adminSessionId: adminSession,
  });
  assert.match(three, /^BEGIN;\nINSERT[\s\S]*COMMIT;$/);
  assert.equal(three.match(/INSERT INTO identity\.auth_session/g).length, 3);
  for (const id of [savedSession, memberSession, adminSession]) assert.ok(three.includes(id));
});
test('the administrator block names the staff identity the session row was written with, and hands the secrets over in the private runtime directory only', () => {
  const { runtimeDir, target } = appOnlyFixture();
  try {
    saveInstanceSettings(target, {
      sessionId: savedSession,
      wrongSigner: true,
      adminSessionId: adminSession,
    });
    const { path, activationAdmin } = enrollActivationAdmin(
      target,
      adminSession,
      adminSecrets,
      proofs,
    );
    assert.deepEqual(activationAdmin.admin, {
      sessionId: adminSession,
      personId: 'np-riley-chen',
      accountId: 'nsa-riley-chen',
    });
    // The same person and account the staff session statement writes.
    const staffSql = sessionInsertSql('northwind-synthetic', savedSession);
    assert.ok(
      staffSql.includes(
        `'${activationAdmin.ordinaryStaff.personId}', 'staff', '${activationAdmin.ordinaryStaff.accountId}'`,
      ),
    );
    const adminSql = adminSessionInsertSql('northwind-synthetic', adminSession);
    assert.ok(
      adminSql.includes(
        `'${activationAdmin.admin.personId}', 'staff', '${activationAdmin.admin.accountId}'`,
      ),
    );
    assert.deepEqual(activationAdmin.catalog, proofs.catalog);
    assert.deepEqual(activationAdmin.suggested, proofs.suggested);
    assert.equal(activationAdmin.rollbackRef, 'synthetic:rollback');
    assert.ok(activationAdmin.catalog.some((entry) => entry.validity === 'revoked'));
    assert.equal(path, join(runtimeDir, 'admin-cookie.json'));
    const handed = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(handed.cookie, adminSecrets.cookie);
    assert.equal(handed.csrf, adminSecrets.csrf);
    assert.match(handed.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/activation-admin\/snapshot$/);
    const settings = readFileSync(join(runtimeDir, 'staff-instance.json'), 'utf8');
    assert.ok(!settings.includes(adminSecrets.cookie) && !settings.includes(adminSecrets.csrf));
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('administrator enrollment refuses an administrator who is ordinary staff, equal secrets, a bad id or a bad catalog, and writes no file', () => {
  const { runtimeDir, target } = appOnlyFixture();
  try {
    const staff = { personId: 'np-morgan-lee', accountId: 'nsa-morgan-lee' };
    for (const admin of [
      { personId: 'np-morgan-lee', accountId: 'nsa-other' },
      { personId: 'np-other', accountId: 'nsa-morgan-lee' },
    ])
      assert.throws(
        () =>
          enrollActivationAdmin(target, adminSession, adminSecrets, proofs, {
            ordinaryStaff: staff,
            activationAdmin: admin,
          }),
        /must differ from ordinary staff/,
      );
    assert.throws(
      () =>
        enrollActivationAdmin(
          target,
          adminSession,
          { cookie: adminSecrets.cookie, csrf: adminSecrets.cookie },
          proofs,
        ),
      /invalid administrator cookie or CSRF value/,
    );
    assert.throws(
      () => enrollActivationAdmin(target, savedSession, adminSecrets, proofs),
      /invalid synthetic administrator session id/,
    );
    assert.throws(
      () => enrollActivationAdmin(target, adminSession, adminSecrets, { catalog: 'x' }),
      /invalid activation proof catalog/,
    );
    assert.equal(existsSync(join(runtimeDir, 'admin-cookie.json')), false);
  } finally {
    rmSync(runtimeDir, { recursive: true });
  }
});
test('app-only follows the kind of the fresh setup: journey and activation-admin databases are not mixed', async () => {
  const journey = appOnlyFixture();
  const admin = appOnlyFixture();
  try {
    saveInstanceSettings(journey.target, { sessionId: savedSession, wrongSigner: true });
    saveInstanceSettings(admin.target, {
      sessionId: savedSession,
      wrongSigner: true,
      adminSessionId: adminSession,
    });
    requireSetupKind(journey.target, true, false);
    requireSetupKind(admin.target, true, true);
    assert.throws(
      () => requireSetupKind(journey.target, true, true),
      /set up for the staff journey .*needs a fresh setup with --activation-admin/,
    );
    assert.throws(
      () => requireSetupKind(admin.target, true, false),
      /set up with --activation-admin .*restart it with --activation-admin/,
    );
    // Reuse is one read; a new session renews the administrator row in the same transaction.
    assert.equal(await admin.resumeAdmin(), adminSession);
    assert.equal(admin.calls.length, 1);
    assert.doesNotMatch(admin.calls[0].input, /\b(INSERT|UPDATE|DELETE)\b/i);
    const renewed = 'nsn-admin-journey-112233445566';
    await admin.open(newSessionId, undefined, renewed);
    assert.equal(admin.calls[1].input.match(/INSERT INTO identity\.auth_session/g).length, 2);
    const saved = JSON.parse(readFileSync(join(admin.runtimeDir, 'staff-instance.json'), 'utf8'));
    assert.equal(saved.adminSessionId, renewed);
    await assert.rejects(journey.resumeAdmin(), /no administrator session/);
    assert.equal(journey.calls.length, 0);
  } finally {
    rmSync(journey.runtimeDir, { recursive: true });
    rmSync(admin.runtimeDir, { recursive: true });
  }
});
test('a fresh --activation-admin setup accepts only an empty database and reads, never writes', async () => {
  const database = (answers) => {
    const asked = [];
    return {
      asked,
      psql: async (sql) => {
        asked.push(sql);
        return answers[asked.length - 1];
      },
    };
  };
  const ok = (stdout) => ({ status: 0, stdout: `${stdout}\n`, stderr: '' });
  // No journal table at all: one catalog read, accepted.
  const brandNew = database([ok('0')]);
  await requireEmptyDatabase(brandNew.psql);
  assert.equal(brandNew.asked.length, 1);
  // A journal with no rows: accepted.
  const emptyJournal = database([ok('1'), ok('0')]);
  await requireEmptyDatabase(emptyJournal.psql);
  assert.equal(emptyJournal.asked.length, 2);
  // A used database: refused with the reason and the way out.
  const used = database([ok('1'), ok('54')]);
  await assert.rejects(
    requireEmptyDatabase(used.psql),
    /needs an empty database, and this one has 54 applied migrations.*without capability events.*new volume/,
  );
  // An unreadable or odd answer is never taken for "empty".
  for (const answers of [
    [{ status: 1, stdout: '', stderr: 'down' }],
    [ok('')],
    [ok('1'), { status: 1, stdout: '', stderr: 'denied' }],
    [ok('1'), ok('many')],
  ])
    await assert.rejects(
      requireEmptyDatabase(database(answers).psql),
      /could not inspect the database/,
    );
  for (const sql of [...brandNew.asked, ...emptyJournal.asked, ...used.asked]) {
    assert.match(sql, /^SELECT count\(\*\) FROM /);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i);
  }
});
test('only an administrator first setup that never completed goes on with kept volumes', () => {
  assert.equal(continuesFirstSetup(true, false), true);
  // A completed setup resumes with --app-only; a plain staff setup has no empty-database check.
  assert.equal(continuesFirstSetup(true, true), false);
  assert.equal(continuesFirstSetup(false, false), false);
  assert.equal(continuesFirstSetup(false, true), false);
});
test('with Docker too slow for the port check, only another container on these ports refuses', () => {
  const target = { project: 'ph-x', ports: { db: 20070, sim: 20071, web: 20072 } };
  // The target's own kept containers, a neighbour on other ports and a stopped one are fine.
  const fine = [
    'ph-x-db\t127.0.0.1:20070->5432/tcp',
    'ph-y-db\t127.0.0.1:20080->5432/tcp, 127.0.0.1:20081->9000/tcp',
    'ph-z-db\t',
  ];
  assert.equal(foreignPortHolder(fine.join('\n'), target), undefined);
  // Another stack's container that publishes one of the ports is the holder.
  const taken = [...fine, 'other-sim\t127.0.0.1:20090->9001/tcp, 127.0.0.1:20071->9000/tcp'];
  assert.deepEqual(foreignPortHolder(taken.join('\r\n'), target), {
    name: 'other-sim',
    port: 20071,
  });
  // The listing answers only a check that Docker was too slow for, never a failed bind probe.
  const slow = 'note: docker is unreachable or timed out\n';
  assert.equal(portCheckFallsBack(3, slow), true);
  assert.equal(portCheckFallsBack(1, slow), false);
  assert.equal(portCheckFallsBack(3, `web 20072 UNKNOWN  could not probe\n${slow}`), false);
  // A published range holds every port inside it, not only its first.
  const ranged = [...fine, 'other\t127.0.0.1:20060-20075->5432-5447/tcp'];
  assert.deepEqual(foreignPortHolder(ranged.join('\n'), target), { name: 'other', port: 20070 });
});
test('the command time limit is ten minutes or a positive whole number of milliseconds', () => {
  assert.equal(commandLimit(undefined), 600_000);
  assert.equal(commandLimit('90000'), 90_000);
  for (const bad of ['0', '-5', '1.5', '10m', ' 5'])
    assert.throws(() => commandLimit(bad), /positive whole number/);
});
test('a fresh setup refuses to reseed over a capability event the seeds did not write', async () => {
  const seeded = seededCapabilityEventIds(
    readFileSync('infra/postgres/seed/005-capability-seed.sql', 'utf8'),
    readFileSync('infra/postgres/staff-journey/capability-activation.sql', 'utf8'),
  );
  // Exactly the 31 seed events and the two journey activation events, no grant references.
  assert.deepEqual(
    seeded,
    Array.from({ length: 33 }, (_, i) => `synthetic-cap-evt-${String(i + 1).padStart(4, '0')}`),
  );
  assert.throws(() => seededCapabilityEventIds('SELECT 1;'), /no seeded capability event ids/);

  // A stand-in database: it evaluates the NOT IN list of the statement it is given.
  const database = (eventIds) => {
    const asked = [];
    return {
      asked,
      psql: async (sql) => {
        asked.push(sql);
        const listed = new Set([...sql.matchAll(/'([^']+)'/g)].map((match) => match[1]));
        const count = eventIds.filter((id) => !listed.has(id)).length;
        return { status: 0, stdout: `${count}\n`, stderr: '' };
      },
    };
  };
  const clean = database(seeded);
  await requireSeedOnlyCapabilityEvents(clean.psql, seeded);
  // The console writes UUIDs; a test or fixture can write an id of the seeded shape.
  for (const foreign of ['ba8044f4-7fe8-4145-af63-3d2992d217c1', 'synthetic-cap-evt-0201'])
    await assert.rejects(
      requireSeedOnlyCapabilityEvents(database([...seeded, foreign]).psql, seeded),
      /holds 1 capability transitions that the seeds did not write.*without capability events.*new volume/,
    );
  for (const sql of clean.asked) {
    assert.match(
      sql,
      /^SELECT count\(\*\) FROM platform_core\.capability_event\s+WHERE event_id NOT IN \(/,
    );
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i);
  }
  // Nothing but well-formed ids reaches the statement, and an odd answer is never "clean".
  const never = async () => assert.fail('no statement expected');
  for (const ids of [undefined, [], ["x'; DROP TABLE t; --"], [...seeded, 'synthetic-cap-evt-1']])
    await assert.rejects(
      requireSeedOnlyCapabilityEvents(never, ids),
      /seeded capability event ids required/,
    );
  for (const bad of [
    { status: 1, stdout: '', stderr: 'down' },
    { status: 0, stdout: '\n', stderr: '' },
    { status: 0, stdout: 'none\n', stderr: '' },
  ])
    await assert.rejects(
      requireSeedOnlyCapabilityEvents(async () => bad, seeded),
      /could not inspect the capability event log/,
    );
});
test('the source scan pattern still sees every way to read the admission seat', () => {
  const scan = /session_id(?!\s*(=\s*'|,))/;
  for (const read of ['seat.session_id', 'const { session_id } = seat', "seat['session_id']"])
    assert.match(read, scan, read);
  for (const sql of ['(tenant_id, session_id, person_id)', "WHERE session_id = 'nsn-x'"])
    assert.doesNotMatch(sql, scan, sql);
});

test('home-page connections: one staff row each in its own tenant, saved for the next start', () => {
  const connections = newShellConnections((kind) => `nsn-${kind}-journey-0123456789ab`);
  assert.deepEqual(
    connections.map((c) => [c.key, c.tenantId]),
    [
      ['clinician', 'northwind-synthetic'],
      ['second-practice', 'riverbend-synthetic'],
    ],
  );
  const sql = sessionRowsSql(
    'northwind-synthetic',
    { sessionId: 'nsn-staff-journey-0123456789ab', connections },
    0,
  );
  assert.match(sql, /^BEGIN;[\s\S]*COMMIT;$/);
  assert.match(
    sql,
    /'northwind-synthetic', 'nsn-clinician-journey-0123456789ab', 'np-dana-okafor'/,
  );
  assert.match(
    sql,
    /'riverbend-synthetic', 'nsn-second-practice-journey-0123456789ab', 'rb-sam-ortiz', 'staff', 'rsa-sam-ortiz',\s+'rde-sam-front-desk', 'aal2', 'active'/,
  );
  const forged = [{ ...connections[0], sessionId: "x'; DROP TABLE t; --" }];
  assert.throws(
    () =>
      sessionRowsSql('northwind-synthetic', {
        sessionId: 'nsn-staff-journey-0123456789ab',
        connections: forged,
      }),
    /invalid synthetic connection session/,
  );
  const runtimeDir = mkdtempSync(join(tmpdir(), 'ph-connections-'));
  try {
    const target = {
      runtimeDir,
      instance: 'i',
      project: 'ph-i',
      ports: { web: 20012, signer: 20014 },
    };
    const saved = { sessionId: 'nsn-staff-journey-0123456789ab', wrongSigner: false };
    saveInstanceSettings(target, { ...saved, connections });
    assert.deepEqual(readInstanceSettings(target, false).connections, connections);
    saveInstanceSettings(target, { ...saved, connections: forged });
    assert.throws(() => readInstanceSettings(target, false), /do not belong to this target/);
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

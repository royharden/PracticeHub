// One-command local run of the synthetic staff journey. Run through `pnpm local:staff`, which
// builds first. Safe to repeat: migrations are journaled, seeds are upserts and the bucket step
// ignores an existing bucket. It never removes a container or a volume.
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const project = 'ph-sf2-d20-j005';
const databasePort = 20130;
const minioPort = 20131;
const appPort = 20147;
const signerPort = 20149;
const tenantId = 'northwind-synthetic';
const owner = ['-U', 'practicehub', '-d', 'practicehub'];
const options = process.argv.slice(2);
const withSigner = options.includes('--wrong-signer');
// Journey-only grants. Never a seed: `pnpm local:test` needs the canonical scaffolded state.
const capabilityActivation = 'infra/postgres/staff-journey/capability-activation.sql';

const compose = [
  'compose',
  '-p',
  project,
  '--project-directory',
  root,
  '-f',
  join(root, 'compose.yaml'),
  '-f',
  join(root, 'compose.staff-local.yaml'),
];

function fail(message) {
  console.error(`local:staff stopped: ${message}`);
  process.exit(1);
}

function run(command, args, input) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => resolveRun({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function psql(sql, psqlArguments) {
  return run(
    'docker',
    [...compose, 'exec', '-T', 'app-postgres', 'psql', ...owner, ...psqlArguments],
    sql,
  );
}

function required(result, step) {
  if (result.status !== 0) fail(`${step} failed.\n${result.stderr}`);
  return result;
}

/** The synthetic values live in compose.yaml and migration 0001; this keeps one copy of each. */
function syntheticValue(path, pattern) {
  const match = pattern.exec(readFileSync(join(root, path), 'utf8'));
  if (match === null) fail(`could not find a synthetic setting in ${path}.`);
  return match[1];
}

function listening(port) {
  return new Promise((resolveProbe) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolveProbe(true);
    });
    socket.once('error', () => resolveProbe(false));
  });
}

// Only retained handles created by this launcher's own server spawn are eligible.
const ownedServerRecords = new WeakSet();
const ownedServers = [];
let bootstrapComplete = false;
let stopPromise;
let stopping = false;
function trackOwnedServer(child) {
  const record = { child, closed: false, error: null };
  ownedServerRecords.add(record);
  child.once('close', () => {
    record.closed = true;
  });
  child.on('error', (error) => {
    record.error = error;
  });
  ownedServers.push(record);
  return record;
}
function stopOwnedServers(records, timeoutMs = 5000) {
  return new Promise((resolveStop, rejectStop) => {
    if (records.some((record) => !ownedServerRecords.has(record) || record.error)) {
      rejectStop(new Error('Owned server custody unknown: unowned/error record.'));
      return;
    }
    const pending = new Set(records.filter((record) => !record.closed));
    if (!pending.size) {
      resolveStop();
      return;
    }
    let settled = false;
    const subscriptions = [];
    let timer;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const off of subscriptions) off();
      if (error) rejectStop(error);
      else resolveStop();
    };
    for (const record of pending) {
      const closed = () => {
        pending.delete(record);
        if (!pending.size) finish();
      };
      const failed = () => finish(new Error('Owned server custody unknown: child error.'));
      record.child.once('close', closed);
      record.child.once('error', failed);
      subscriptions.push(() => {
        record.child.off('close', closed);
        record.child.off('error', failed);
      });
    }
    timer = setTimeout(
      () => finish(new Error('Owned server custody unknown: close deadline.')),
      timeoutMs,
    );
    for (const record of [...pending]) {
      if (settled) break;
      // ChildProcess.kill uses its retained process handle; never process.kill(pid) or taskkill.
      // An exit without the observed close cannot be reinterpreted as current ownership.
      try {
        if (!record.child.kill())
          finish(new Error('Owned server custody unknown: retained handle refused stop.'));
      } catch {
        finish(new Error('Owned server custody unknown: retained handle stop threw.'));
      }
    }
  });
}
function stop() {
  stopping = true;
  if (!stopPromise) stopPromise = stopOwnedServers(ownedServers);
  return stopPromise;
}
function sendControl(type, nonce, afterSent) {
  if (!process.connected || typeof process.send !== 'function') return;
  process.send({ type, nonce }, (error) => {
    if (error) console.error('Owned descendant custody unknown: IPC acknowledgment failed.');
    else afterSent?.();
  });
}
const proofControlNonce = process.env.PH_PROOF_SHUTDOWN_NONCE;
process.on('message', (message) => {
  if (
    !proofControlNonce ||
    !message ||
    typeof message !== 'object' ||
    message.type !== 'proof-owned-stop' ||
    message.nonce !== proofControlNonce
  )
    return;
  if (!bootstrapComplete) {
    console.error('Owned descendant custody unknown: bootstrap has not completed.');
    sendControl('proof-owned-stop-unknown', proofControlNonce);
    return;
  }
  stop().then(
    () => sendControl('proof-owned-stop-complete', proofControlNonce, () => process.exit(0)),
    () => {
      console.error('Owned descendant custody unknown: retained server handles did not close.');
      sendControl('proof-owned-stop-unknown', proofControlNonce);
    },
  );
});
process.on('disconnect', () => {
  if (!proofControlNonce) return;
  if (!bootstrapComplete) {
    console.error('Owned descendant custody unknown: parent interrupted during bootstrap.');
    return;
  }
  stop().then(
    () => process.exit(0),
    () => console.error('Owned descendant custody unknown after parent disconnect.'),
  );
});

async function proofControlSelfChecks() {
  const { EventEmitter } = await import('node:events');
  const { strict: assert } = await import('node:assert');
  class FakeChild extends EventEmitter {
    calls = 0;
    constructor(behavior) {
      super();
      this.behavior = behavior;
    }
    kill() {
      this.calls++;
      return this.behavior(this);
    }
  }
  let child = new FakeChild((self) => {
    self.emit('close', 0);
    return true;
  });
  await stopOwnedServers([trackOwnedServer(child)], 20);
  assert.equal(child.calls, 1);
  child = new FakeChild(() => {
    throw new Error('must not kill observed exited child');
  });
  let record = trackOwnedServer(child);
  child.emit('close', 0);
  await stopOwnedServers([record], 20);
  assert.equal(child.calls, 0);
  child = new FakeChild(() => false);
  record = trackOwnedServer(child);
  await assert.rejects(stopOwnedServers([record], 20), /custody unknown/);
  assert.equal(child.calls, 1);
  child = new FakeChild(() => true);
  await assert.rejects(
    stopOwnedServers([{ child, closed: false, error: null }], 20),
    /custody unknown/,
  );
  assert.equal(child.calls, 0);
  child = new FakeChild((self) => {
    self.emit('error', new Error('fake stop error'));
    return true;
  });
  await assert.rejects(stopOwnedServers([trackOwnedServer(child)], 20), /custody unknown/);
  child = new FakeChild(() => true);
  record = trackOwnedServer(child);
  await assert.rejects(stopOwnedServers([record], 5), /deadline/);
  assert.equal(record.closed, false);
  console.log(
    'proof-owned-server selfcheck PASS: fake handles only, normal/exited/refused/unowned/error/timeout; no sockets or process creation.',
  );
}
if (options.length === 1 && options[0] === '--proof-control-self-test') {
  await proofControlSelfChecks();
  process.exit(0);
}

if (options.some((option) => option !== '--wrong-signer')) {
  fail('the only option is --wrong-signer.');
}

async function loadTools() {
  const dist = join(root, 'tools/local-tools/dist');
  try {
    const [cli, migrations] = await Promise.all([
      import(pathToFileURL(join(dist, 'cli.js')).href),
      import(pathToFileURL(join(dist, 'migrations.js')).href),
    ]);
    if (!Array.isArray(cli.localSeedPaths)) throw new Error('stale build');
    return { seedPaths: cli.localSeedPaths, ...migrations };
  } catch {
    return fail('local tools are not built. Use `pnpm local:staff`.');
  }
}

const { seedPaths, activePsqlSql, discoverMigrations, psqlArguments, runMigrationsAsync } =
  await loadTools();

// Validate the whole batch before any effect, as the local CLI does.
const migrations = discoverMigrations(root);
for (const migration of migrations) activePsqlSql(migration.bytes.toString('utf8'));
const seeds = seedPaths.map((path) => ({ path, sql: readFileSync(join(root, path)) }));
for (const seed of seeds) activePsqlSql(seed.sql.toString('utf8'));
const activation = readFileSync(join(root, capabilityActivation));
activePsqlSql(activation.toString('utf8'));

const sessionId = `nsn-staff-journey-${randomBytes(6).toString('hex')}`;
const webRoot = join(root, 'apps/web/dist');
const serverEntry = join(root, 'apps/server/dist/staff-main.js');
const config = {
  port: appPort,
  sessionId,
  tenantId,
  subjectPersonId: 'np-alex-rivera',
  subjectEndpointId: 'nce-alex-portal-email',
  webRoot,
  database: {
    host: '127.0.0.1',
    port: databasePort,
    database: 'practicehub',
    user: 'practicehub_app',
    password: syntheticValue(
      'modules/platform-core/migrations/0001-tenancy.sql',
      /ROLE practicehub_app WITH PASSWORD '([^']+)'/,
    ),
  },
  objectStore: {
    synthetic: true,
    endPoint: '127.0.0.1',
    port: minioPort,
    useSSL: false,
    accessKey: syntheticValue('compose.yaml', /MINIO_ROOT_USER: (\S+)/),
    secretKey: syntheticValue('compose.yaml', /MINIO_ROOT_PASSWORD: (\S+)/),
  },
};

// The same session, verifying someone other than the filed subject, for the wrong-signer case.
const signer = {
  ...config,
  port: signerPort,
  subjectPersonId: 'np-casey-rivera',
  subjectEndpointId: 'nce-rivera-phone',
};
const instances = withSigner ? [config, signer] : [config];
for (const built of [serverEntry, join(webRoot, 'index.html')]) {
  if (!existsSync(built)) fail('the app is not built. Use `pnpm local:staff`.');
}

// Between the seeds and the activation the grants read scaffolded, so an old app must be gone.
for (const { port } of instances) {
  if (await listening(port)) fail(`port ${port} is in use. Stop the running app first.`);
}

console.log(`Starting PostgreSQL and MinIO (compose project ${project})...`);
// An existing journey container is never recreated, so a compose edit does not reach it.
required(
  await run('docker', [
    ...compose,
    'up',
    '--detach',
    '--pull',
    'never',
    '--no-build',
    '--wait',
    '--no-recreate',
    'app-postgres',
    'minio',
  ]),
  'compose up',
);

console.log(`Applying ${migrations.length} migrations...`);
const report = await runMigrationsAsync(migrations, (sql) => psql(sql, psqlArguments));
console.log(`Migrations: ${report.applied} applied, ${report.skipped} already applied.`);

// Activation events skip on conflict, so a database holding the earlier package-labelled rows
// could never be corrected by a repeat. Stop rather than leave them in the log.
const earlier = required(
  await psql(
    `SELECT count(*) FROM platform_core.capability_event
      WHERE event_id IN ('synthetic-cap-evt-0032', 'synthetic-cap-evt-0033')
        AND evidence_refs::text ~ 'wp-0';`,
    psqlArguments,
  ),
  'activation history check',
);
if (earlier.stdout.trim() !== '0') {
  fail(`this database holds an earlier capability activation. Use a new volume for ${project}.`);
}

console.log(`Applying ${seeds.length} synthetic seed files...`);
for (const seed of seeds) required(await psql(seed.sql, psqlArguments), seed.path);

// On every run: re-seeding resets these grants, and this file restores them.
console.log('Applying the journey capability activation...');
required(await psql(activation, psqlArguments), capabilityActivation);

required(
  await run('docker', [
    ...compose,
    'exec',
    '-T',
    'minio',
    'sh',
    '-c',
    'mc alias set journey http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null && mc mb --ignore-existing journey/documents',
  ]),
  'bucket setup',
);

// Written with the host clock: the server compares against it, and a database clock running
// ahead would make a fresh session look like it comes from the future.
const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
required(
  await psql(
    `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ('${tenantId}', '${sessionId}', 'np-morgan-lee', 'staff', 'nsa-morgan-lee',
             'nde-morgan-workstation', 'aal2', 'active', '${startedAt}', '${startedAt}',
             NULL, NULL, true);`,
    psqlArguments,
  ),
  'synthetic session',
);

console.log(`PostgreSQL and MinIO keep running. To stop them: docker compose -p ${project} stop`);
const servers = instances.map((instance) => {
  const server = spawn(process.execPath, [serverEntry], {
    cwd: root,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  trackOwnedServer(server);
  server.stdin.end(JSON.stringify(instance));
  return server;
});

// Every server now has a retained handle and observed-close tracker.
bootstrapComplete = true;
process.once('SIGINT', () => {
  stop().then(
    () => process.exit(0),
    () => console.error('Owned descendant custody unknown after SIGINT.'),
  );
});
process.once('SIGTERM', () => {
  stop().then(
    () => process.exit(0),
    () => console.error('Owned descendant custody unknown after SIGTERM.'),
  );
});
for (const server of servers) {
  server.on('close', (status) => {
    if (!stopping)
      stop().then(
        () => {
          console.error(
            `an owned app exited unexpectedly (status ${status}); owned server handles closed.`,
          );
          process.exit(1);
        },
        () => console.error('Owned descendant custody unknown after unexpected app exit.'),
      );
  });
}

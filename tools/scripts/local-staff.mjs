// Local synthetic staff target owned by the caller's agent-ports claim from this checkout.
// No implicit install, pull or legacy target.
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import console from 'node:console';
import { createInterface } from 'node:readline';
import { setTimeout, clearTimeout } from 'node:timers';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  commandLimit,
  loadTarget,
  readJson,
  sanitizedEnvironment,
  verifyPins,
} from './local-staff/config.mjs';
import {
  foreignPortHolder,
  portCheckFallsBack,
  validateRetainedContainer,
} from './local-staff/resources.mjs';
import {
  checkActivationProofs,
  enrollActivationAdmin,
  enrollMember,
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
  sessionRowsSql,
} from './local-staff/app-only.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tenantId = 'northwind-synthetic';
const owner = ['-U', 'practicehub', '-d', 'practicehub'];
let commandLimitMs = commandLimit();
const options = process.argv.slice(2);
const withSigner = options.includes('--wrong-signer');
// Start the app again on the retained database and object store: no Compose start, no
// migration, no seed and no new session row. Needs an earlier fresh setup of the same target.
const appOnly = options.includes('--app-only');
// With --app-only: write one new session row, because the saved one idle-expires after 300 s.
const newSession = options.includes('--new-session');
// Enroll one synthetic member portal session next to the staff session. Off: /member is 404.
const withMember = options.includes('--member');
// A separate kind of launch from the staff journey: enroll the synthetic activation administrator
// and skip the journey capability activation, so the console has a transition left to approve.
const withAdmin = options.includes('--activation-admin');
// With --activation-admin: apply the journey capability activation anyway, so one launch serves
// the staff journey, the member page and the administrator console (the v1 demo).
const journeyActivation = options.includes('--journey-activation');
// Accepted for this round only: the claim-owner check is now the only mode (WP-GATE).
const pilot = options.includes('--pilot');
let target;
let childEnv;
let compose;
let project;
let databasePort;
let minioPort;
let appPort;
let signerPort;
let deadlineAt;
// Journey-only grants. Never a seed: `pnpm local:test` needs the canonical scaffolded state.
const capabilityActivation = 'infra/postgres/staff-journey/capability-activation.sql';

function fail(message) {
  console.error(`local:staff stopped: ${message}`);
  process.exit(1);
}

function run(command, args, input) {
  return new Promise((resolveRun, reject) => {
    if (deadlineAt && Date.now() >= deadlineAt) {
      reject(new Error('finite launch deadline reached; retained data requires inspection'));
      return;
    }
    const child = spawn(command, args, {
      cwd: root,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let exceeded = false;
    // Ten minutes per command unless PH_LOCAL_STAFF_CMD_TIMEOUT_MS says otherwise: on a busy
    // machine one `docker ps` has taken 90 seconds, and the port check and `compose up` each
    // make several Docker calls.
    const timer = setTimeout(
      () => {
        exceeded = true;
        child.kill();
      },
      Math.min(commandLimitMs, deadlineAt ? deadlineAt - Date.now() : commandLimitMs),
    );
    const collect = (chunk, stream) => {
      if (stdout.length + stderr.length + chunk.length > 1024 * 1024) {
        exceeded = true;
        child.kill();
        return;
      }
      if (stream === 'stdout') stdout += chunk;
      else stderr += chunk;
    };
    child.stdout.on('data', (chunk) => collect(chunk, 'stdout'));
    child.stderr.on('data', (chunk) => collect(chunk, 'stderr'));
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveRun({
        status: exceeded ? 1 : status,
        stdout,
        stderr: exceeded ? 'command time/output bound reached; effect requires inspection' : stderr,
      });
    });
    child.stdin.end(input);
  });
}

/** A read-only Docker question. A busy Docker Desktop now and then answers one request with
 * "500 Internal Server Error" and answers the same request correctly a moment later, so that
 * one answer is asked for once more. Commands with an effect go through `run` and are not. */
async function ask(command, args) {
  const first = await run(command, args);
  if (first.status === 0 || !/returned 500 Internal Server Error/.test(first.stderr)) return first;
  console.log('Docker answered with an engine error; asking once more...');
  return run(command, args);
}

async function psql(sql, psqlArguments) {
  return run(
    target.tools.compose,
    [...compose, 'exec', '-T', 'app-postgres', 'psql', ...owner, ...psqlArguments],
    sql,
  );
}

function required(result, step) {
  if (result.status !== 0) fail(`${step} failed.\n${result.stdout}\n${result.stderr}`);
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
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolveProbe(true);
    });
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
    if (records.some((record) => !ownedServerRecords.has(record))) {
      rejectStop(new Error('Owned server custody unknown: unowned record.'));
      return;
    }
    const pending = new Set(records.filter((record) => !record.closed && !record.error));
    let failure = records.some((record) => record.error)
      ? new Error('Owned server custody unknown: child error.')
      : null;
    let issuingStops = true;
    const subscriptions = [];
    let timer;
    const finish = () => {
      clearTimeout(timer);
      for (const off of subscriptions) off();
      if (failure) rejectStop(failure);
      else resolveStop();
    };
    const observed = (record, error) => {
      failure ??= error;
      pending.delete(record);
      if (!issuingStops && !pending.size) finish();
    };
    for (const record of pending) {
      const closed = () => observed(record, null);
      const failed = () =>
        observed(record, new Error('Owned server custody unknown: child error.'));
      record.child.once('close', closed);
      record.child.once('error', failed);
      subscriptions.push(() => {
        record.child.off('close', closed);
        record.child.off('error', failed);
      });
    }
    for (const record of pending) {
      // ChildProcess.kill uses its retained process handle; never process.kill(pid) or taskkill.
      // An exit without the observed close cannot be reinterpreted as current ownership.
      try {
        if (!record.child.kill())
          observed(
            record,
            new Error('Owned server custody unknown: retained handle refused stop.'),
          );
      } catch {
        observed(record, new Error('Owned server custody unknown: retained handle stop threw.'));
      }
    }
    issuingStops = false;
    if (!pending.size) finish();
    else {
      timer = setTimeout(() => {
        failure ??= new Error('Owned server custody unknown: close deadline.');
        finish();
      }, timeoutMs);
    }
  });
}
function stop() {
  stopping = true;
  if (!stopPromise) stopPromise = stopOwnedServers(ownedServers);
  return stopPromise;
}
// A console interrupt can reach the Windows command wrapper and children together.
// This foreground command lets the launcher request closure through its retained handles.
function listenForStop(input, requestStop) {
  const lines = createInterface({ input, terminal: false });
  function onLine(line) {
    if (line.trim() !== 'stop') return;
    lines.off('line', onLine);
    lines.close();
    requestStop();
  }
  lines.on('line', onLine);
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
  const ownedPeer = trackOwnedServer(new FakeChild(() => true));
  await assert.rejects(
    stopOwnedServers([ownedPeer, { child, closed: false, error: null }], 20),
    /custody unknown/,
  );
  assert.equal(child.calls, 0);
  assert.equal(ownedPeer.child.calls, 0);
  child = new FakeChild((self) => {
    self.emit('error', new Error('fake stop error'));
    return true;
  });
  await assert.rejects(stopOwnedServers([trackOwnedServer(child)], 20), /custody unknown/);
  child = new FakeChild(() => true);
  record = trackOwnedServer(child);
  await assert.rejects(stopOwnedServers([record], 5), /deadline/);
  assert.equal(record.closed, false);
  for (const signerFailedBeforeStop of [true, false]) {
    const app = trackOwnedServer(new FakeChild(() => signerFailedBeforeStop));
    const signer = trackOwnedServer(new FakeChild(() => true));
    if (signerFailedBeforeStop) {
      signer.child.emit('error', new Error('signer failed to start'));
      signer.child.emit('close', -1);
    }
    const healthy = signerFailedBeforeStop ? app : signer;
    let settled = false;
    const result = stopOwnedServers([app, signer]).finally(() => {
      settled = true;
    });
    const rejected = assert.rejects(result, /custody unknown/);
    assert.equal(app.child.calls, 1);
    assert.equal(signer.child.calls, signerFailedBeforeStop ? 0 : 1);
    await Promise.resolve();
    assert.equal(settled, false);
    healthy.child.emit('close', 0);
    await rejected;
    assert.equal(app.closed, signerFailedBeforeStop);
  }
  // A later signer error must still wait for the healthy app's close receipt.
  {
    const app = trackOwnedServer(new FakeChild(() => true));
    const signer = trackOwnedServer(new FakeChild(() => true));
    let outcome = 'pending';
    stopOwnedServers([app, signer]).then(
      () => {
        outcome = 'success';
      },
      (error) => {
        outcome = error.message;
      },
    );
    assert.deepEqual([app.child.calls, signer.child.calls], [1, 1]);
    await Promise.resolve();
    signer.child.emit('error', new Error('signer failed during shutdown'));
    await Promise.resolve();
    assert.equal(outcome, 'pending');
    assert.equal(app.closed, false);
    app.child.emit('close', 0);
    await Promise.resolve();
    assert.equal(outcome, 'Owned server custody unknown: child error.');
    assert.equal(app.closed, true);
    assert.equal(signer.closed, false);
  }
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough();
  const app = trackOwnedServer(new FakeChild(() => true));
  const signer = trackOwnedServer(new FakeChild(() => true));
  let closure;
  listenForStop(input, () => {
    closure = stopOwnedServers([app, signer]);
  });
  input.write('other\r\nsto');
  assert.equal(closure, undefined);
  input.write('p\r\n');
  assert.equal(app.child.calls, 1);
  assert.equal(signer.child.calls, 1);
  let allClosed = false;
  const observed = closure.then(() => {
    allClosed = true;
  });
  app.child.emit('close', 0);
  await Promise.resolve();
  assert.equal(allClosed, false);
  signer.child.emit('close', 0);
  await observed;
  assert.equal(allClosed, true);
  input.end();
  console.log(
    'proof-owned-server selfcheck PASS: fake handles only, normal/exited/refused/unowned/error/timeout; no sockets or process creation.',
  );
}
if (options.length === 1 && options[0] === '--proof-control-self-test') {
  await proofControlSelfChecks();
  process.exit(0);
}

try {
  const configIndex = options.indexOf('--config');
  if (configIndex < 0 || options.filter((o) => o === '--config').length !== 1)
    throw new Error('one --config path required');
  const remaining = options.filter((_, i) => i !== configIndex && i !== configIndex + 1);
  if (
    remaining.some(
      (o) =>
        ![
          '--wrong-signer',
          '--install',
          '--fetch-dependencies',
          '--app-only',
          '--new-session',
          '--member',
          '--activation-admin',
          '--journey-activation',
          '--pilot',
        ].includes(o),
    )
  )
    throw new Error('unknown option');
  if (appOnly && remaining.includes('--install'))
    throw new Error('--app-only installs and builds nothing; it cannot be combined with --install');
  if (newSession && !appOnly)
    throw new Error('--new-session requires --app-only; a fresh setup already creates a session');
  if (remaining.includes('--fetch-dependencies') && !remaining.includes('--install'))
    throw new Error('--fetch-dependencies requires --install');
  if (pilot) console.log('--pilot is now the default and has no effect');
  target = loadTarget(options[configIndex + 1], root);
  deadlineAt = Date.now() + target.maxRunSeconds * 1000;
  commandLimitMs = commandLimit(process.env.PH_LOCAL_STAFF_CMD_TIMEOUT_MS);
  if (process.version !== 'v24.18.0') throw new Error('installed Node 24.18.0 required');
  project = target.project;
  ({ db: databasePort, sim: minioPort, web: appPort, signer: signerPort } = target.ports);
  childEnv = sanitizedEnvironment(target, process.execPath);
  // All approved bytes are checked before build/install/Compose/SQL effects.
  verifyPins(root, target.sourcePins, [
    'compose.yaml',
    'compose.staff-local.yaml',
    'pnpm-lock.yaml',
    'package.json',
  ]);
  const sqlRoots = readdirSync(join(root, 'modules'), { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(root, 'modules', entry.name, 'migrations')),
    )
    .map((entry) => `modules/${entry.name}/migrations`);
  const sqlInputs = [...sqlRoots, 'infra/postgres'].flatMap((base) =>
    readdirSync(join(root, base), { recursive: true })
      .filter((p) => p.endsWith('.sql'))
      .map((p) => `${base}/${p.replaceAll('\\', '/')}`),
  );
  verifyPins(root, target.sourcePins, sqlInputs);
  const seed024 = 'infra/postgres/seed/024-ai-gateway-seed.sql';
  console.log(`Validated ${seed024} SHA-256 ${target.sourcePins[seed024]}.`);
  console.log(`Validated explicit synthetic target ${project}; owner ${target.ownerId}.`);
} catch (error) {
  fail(error.message);
}

// Read-only checks precede even task-owned configuration writes and builds.
const portCheck = await run(target.tools.python, [
  target.tools.portsScript,
  'check',
  `ph/${target.instance}`,
]);
if (portCheckFallsBack(portCheck.status, portCheck.stdout)) {
  // agent-ports gives Docker 30 seconds, and a busy Docker takes longer to list containers. Its
  // ledger and bind checks did run; the one open question is whether another container
  // publishes these ports, so ask Docker here under this launcher's own time limit. One
  // listing only: inspecting every container took over seven minutes on a busy machine.
  console.log('The port check could not reach Docker in time; asking Docker directly...');
  const listed = required(
    await run(target.tools.docker, [
      'ps',
      '-a',
      '--no-trunc',
      '--format',
      '{{.Names}}\t{{.Ports}}',
    ]),
    'container listing for the port check',
  ).stdout;
  const holder = foreignPortHolder(listed, target);
  if (holder) fail(`port ${holder.port} is published by another container: ${holder.name}`);
  console.log(`No other container publishes the ports of ph/${target.instance}.`);
} else required(portCheck, 'live agent-ports check');
const version = required(
  await run(process.execPath, [target.tools.pnpm, '--version']),
  'installed pnpm',
);
if (version.stdout.trim() !== '11.9.0') fail('installed pnpm 11.9.0 required');

// Only a dedicated empty/sanitized Docker config is consumed, never inherited credentials.
mkdirSync(join(target.runtimeDir, 'docker'), { recursive: true });
for (const [name, content] of [
  ['docker/config.json', '{}'],
  ['npmrc', 'manage-package-manager-versions=false\nengine-strict=true\n'],
  ['npmrc-global', ''],
  ['compose.env', ''],
]) {
  const path = join(target.runtimeDir, name);
  if (existsSync(path) && readFileSync(path, 'utf8') !== content)
    fail(`non-sanitized task config: ${name}`);
  writeFileSync(path, content, { flag: 'w' });
}
compose = [
  '--env-file',
  join(target.runtimeDir, 'compose.env'),
  '-p',
  project,
  '--project-directory',
  root,
  '-f',
  join(root, 'compose.yaml'),
  '-f',
  join(root, 'compose.staff-local.yaml'),
];
const desired = JSON.parse(
  required(
    await ask(target.tools.compose, [...compose, 'config', '--format', 'json']),
    'resolved Compose configuration',
  ).stdout,
);
const images = {};
for (const service of ['app-postgres', 'minio']) {
  images[service] = JSON.parse(
    required(
      await ask(target.tools.docker, ['image', 'inspect', desired.services[service].image]),
      `installed pinned ${service} image (explicit dependency setup required; no automatic pull)`,
    ).stdout,
  )[0];
}

// Inspect exact names, including stopped resources. An owned restart is allowed; foreign labels refuse.
const labelsMatch = (labels) =>
  labels?.['agentports.project'] === 'ph' &&
  labels?.['agentports.instance'] === target.instance &&
  labels?.['agentports.owner'] === target.ownerId;
async function validateRetainedResources(requirePresent = false) {
  for (const [kind, names] of [
    ['container', [`${project}-db`, `${project}-sim`]],
    ['volume', [`${project}_app-postgres-data`, `${project}_minio-data`]],
    ['network', [`${project}_default`]],
  ]) {
    const actual = required(
      await ask(
        target.tools.docker,
        kind === 'container'
          ? ['ps', '-a', '--format', '{{.Names}}']
          : [kind, 'ls', '--format', '{{.Name}}'],
      ),
      `${kind} inventory`,
    ).stdout;
    if (requirePresent && names.some((name) => !actual.split(/\r?\n/).includes(name)))
      fail(`expected owned ${kind} missing after startup`);
    const existing = names.filter((n) => actual.split(/\r?\n/).includes(n));
    if (
      target.requireFreshStorage &&
      !requirePresent &&
      kind === 'volume' &&
      existing.length &&
      !continuesFirstSetup(withAdmin, existsSync(join(target.runtimeDir, 'staff-instance.json')))
    )
      fail('fresh target already has storage; use --app-only for an existing staff journey');
    for (const name of existing) {
      const item = JSON.parse(
        required(await ask(target.tools.docker, [kind, 'inspect', name]), `${kind} inspect`).stdout,
      )[0];
      if (!labelsMatch(kind === 'container' ? item.Config.Labels : item.Labels))
        fail(`foreign ${kind}: ${name}`);
      if (kind === 'volume' && (item.Driver !== 'local' || Object.keys(item.Options ?? {}).length))
        fail(`retained volume driver/options drift: ${name}`);
      if (
        kind === 'network' &&
        (item.Driver !== 'bridge' ||
          item.Internal ||
          item.IPAM.Config.length !== 1 ||
          item.IPAM.Config[0].Subnet !== target.subnet ||
          item.IPAM.Config[0].Gateway !== target.gateway)
      )
        fail(`retained network topology drift: ${name}`);
      if (kind === 'container') {
        const service = name.endsWith('-db') ? 'app-postgres' : 'minio';
        validateRetainedContainer(item, desired.services[service], images[service], target);
      }
    }
  }
}
// App-only starts nothing, so every retained resource must already be there.
await validateRetainedResources(appOnly);

const listNetworks = async () =>
  required(await ask(target.tools.docker, ['network', 'ls', '-q']), 'network inventory')
    .stdout.trim()
    .split(/\s+/)
    .filter(Boolean);
let networks = await listNetworks();
let inspectedNetworks = networks.length
  ? await run(target.tools.docker, ['network', 'inspect', ...networks])
  : undefined;
if (inspectedNetworks && inspectedNetworks.status !== 0) {
  // Another stack on this machine can create or remove a network between the listing and the
  // inspection, and Docker then fails the whole command. List afresh and ask once more.
  console.log('A network changed during the subnet check; listing the networks again...');
  networks = await listNetworks();
  inspectedNetworks = networks.length
    ? await run(target.tools.docker, ['network', 'inspect', ...networks])
    : undefined;
}
if (inspectedNetworks) {
  const items = JSON.parse(required(inspectedNetworks, 'IPAM inspection').stdout);
  const ipv4 = (ip) => ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
  const range = (cidr) => {
    const [ip, bits] = cidr.split('/');
    const size = 2 ** (32 - Number(bits));
    const start = Math.floor(ipv4(ip) / size) * size;
    return [start, start + size - 1];
  };
  const [start, end] = range(target.subnet);
  for (const item of items)
    for (const cfg of item.IPAM.Config ?? []) {
      if (!cfg.Subnet || cfg.Subnet.includes(':')) continue;
      const [otherStart, otherEnd] = range(cfg.Subnet);
      if (
        start <= otherEnd &&
        otherStart <= end &&
        !(
          item.Name === `${project}_default` &&
          labelsMatch(item.Labels) &&
          cfg.Subnet === target.subnet
        )
      )
        fail(`subnet overlaps existing network ${item.Name}`);
    }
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

let seedPaths, psqlArguments, runMigrationsAsync, migrations, seeds, activation;
let sessionId;
let memberSessionId;
let adminSessionId;
// The clinician and second-practice doors of the home page; undefined without their seed.
let connections;
const newId = (kind) => `nsn-${kind}-journey-${randomBytes(6).toString('hex')}`;
// The fixed synthetic proof catalog, read before any effect.
let adminProofs;
if (withAdmin) {
  try {
    adminProofs = checkActivationProofs(
      readJson(join(root, 'tools/scripts/local-staff/activation-admin-catalog.json')),
    );
  } catch (error) {
    fail(error.message);
  }
}
if (appOnly) {
  try {
    const resume = { target, tenantId, wrongSigner: withSigner, compose, run };
    sessionId = await resumeInstance(resume);
    requireSetupKind(target, withSigner, withAdmin);
    connections = readInstanceSettings(target, withSigner).connections;
    if (newSession) {
      if (connections) connections = newShellConnections(newId);
      if (withMember) memberSessionId = newId('member');
      if (withAdmin) adminSessionId = newId('admin');
      sessionId = await openNewSession({
        ...resume,
        sessionId: newId('staff'),
        memberSessionId,
        adminSessionId,
        connections,
      });
    } else {
      if (withMember) memberSessionId = await resumeMemberSession(resume);
      if (withAdmin) adminSessionId = await resumeAdminSession(resume);
    }
  } catch (error) {
    fail(error.message);
  }
  const rows = 1 + (withMember ? 1 : 0) + (withAdmin ? 1 : 0);
  console.log(
    newSession
      ? `App-only restart on retained ${project} with a new session ${sessionId}: ${rows === 1 ? 'one session row' : `${rows} session rows`} inserted; no Compose start, migration or seed.`
      : `App-only restart on retained ${project}: no Compose start, migration, seed or session insert; reusing session ${sessionId}.`,
  );
} else {
  if (options.includes('--install')) {
    required(
      await run(process.execPath, [
        target.tools.pnpm,
        'install',
        '--frozen-lockfile',
        '--ignore-scripts',
        ...(options.includes('--fetch-dependencies') ? [] : ['--offline']),
        '--store-dir',
        join(target.runtimeDir, 'pnpm-store'),
      ]),
      'explicit dependency bootstrap',
    );
  }
  for (const args of [
    ['--filter', '@practicehub/web', 'run', 'build'],
    ['--filter', '@practicehub/web', 'run', 'build:server'],
    ['--filter', '@practicehub/local-tools', 'run', 'build'],
  ]) {
    const result = required(
      await run(process.execPath, [target.tools.pnpm, ...args]),
      'staff build',
    );
    console.log(result.stdout);
  }

  const tools = await loadTools();
  ({ seedPaths, psqlArguments, runMigrationsAsync } = tools);

  // Validate the whole batch before any effect, as the local CLI does.
  migrations = tools.discoverMigrations(root);
  for (const migration of migrations) tools.activePsqlSql(migration.bytes.toString('utf8'));
  seeds = seedPaths.map((path) => ({ path, sql: readFileSync(join(root, path)) }));
  for (const seed of seeds) tools.activePsqlSql(seed.sql.toString('utf8'));
  activation = readFileSync(join(root, capabilityActivation));
  tools.activePsqlSql(activation.toString('utf8'));
  verifyPins(root, target.sourcePins, [...seedPaths, capabilityActivation]);
  sessionId = newId('staff');
  if (withMember) memberSessionId = newId('member');
  if (withAdmin) adminSessionId = newId('admin');
  // Their people exist only once the shell personas seed is in the seed list.
  if (seedPaths.some((path) => path.endsWith('-shell-personas-seed.sql')))
    connections = newShellConnections(newId);
}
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

if (!appOnly) {
  console.log(`Starting PostgreSQL and MinIO (compose project ${project})...`);
  verifyPins(root, target.sourcePins, [...seedPaths, capabilityActivation]);
  // An existing journey container is never recreated, so a compose edit does not reach it.
  required(
    await run(target.tools.compose, [
      ...compose,
      'up',
      '--detach',
      '--pull',
      'never',
      '--no-build',
      '--wait',
      '--wait-timeout',
      '300',
      '--no-recreate',
      'app-postgres',
      'minio',
    ]),
    'compose up',
  );
  await validateRetainedResources(true);

  // An activation-admin setup never reseeds a used database (see requireEmptyDatabase).
  if (withAdmin) {
    try {
      await requireEmptyDatabase((sql) => psql(sql, psqlArguments));
    } catch (error) {
      fail(error.message);
    }
  }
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

  // No reseed over a transition made at run time (see requireSeedOnlyCapabilityEvents).
  try {
    const capabilitySeed = seeds.find((seed) => seed.path.endsWith('005-capability-seed.sql'));
    if (!capabilitySeed) throw new Error('the capability seed is not in the seed list');
    await requireSeedOnlyCapabilityEvents(
      (sql) => psql(sql, psqlArguments),
      seededCapabilityEventIds(capabilitySeed.sql.toString('utf8'), activation.toString('utf8')),
    );
  } catch (error) {
    fail(error.message);
  }
  console.log(`Applying ${seeds.length} synthetic seed files...`);
  for (const seed of seeds) required(await psql(seed.sql, psqlArguments), seed.path);

  // On every run: re-seeding resets these grants, and this file restores them. An
  // activation-admin launch leaves them scaffolded for the console to transition.
  if (withAdmin && !journeyActivation)
    console.log(
      'Skipping the journey capability activation (--activation-admin): documents.intake stays scaffolded, so the staff journey would refuse at filing on this database.',
    );
  else {
    console.log('Applying the journey capability activation...');
    required(await psql(activation, psqlArguments), capabilityActivation);
  }

  required(
    await run(target.tools.compose, [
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

  const sessions = { sessionId, memberSessionId, adminSessionId, connections };
  required(await psql(sessionRowsSql(tenantId, sessions), psqlArguments), 'synthetic sessions');
  saveInstanceSettings(target, { ...sessions, wrongSigner: withSigner });
}

// Only the web app gets the connections and the member and administrator blocks; the wrong-signer app verifies
// someone else. A file left by a killed earlier launch is cleared when its switch is off.
if (connections) config.connections = connections;
if (!withAdmin) rmSync(join(target.runtimeDir, 'admin-cookie.json'), { force: true });
else {
  const enrolled = enrollActivationAdmin(
    target,
    adminSessionId,
    { cookie: randomBytes(32).toString('hex'), csrf: randomBytes(32).toString('hex') },
    adminProofs,
  );
  config.activationAdmin = enrolled.activationAdmin;
  process.on('exit', () => rmSync(enrolled.path, { force: true }));
  console.log(
    `Activation administrator enrolled (session ${adminSessionId}); the cookie and CSRF values for this launch are in ${enrolled.path}`,
  );
  if (appOnly && !newSession)
    console.log(
      'The reused administrator session locks after its idle limit; if the console answers 401, restart with --new-session.',
    );
}
// Without --member, a cookie file left by a killed earlier launch is cleared.
if (!withMember) rmSync(join(target.runtimeDir, 'member-cookie.json'), { force: true });
else {
  const enrolled = enrollMember(target, memberSessionId, randomBytes(32).toString('base64url'));
  config.member = enrolled.member;
  // The value is useless once this launcher's app is gone; do not leave it behind.
  process.on('exit', () => rmSync(enrolled.path, { force: true }));
  console.log(
    `Member portal enrolled (session ${memberSessionId}); the ph_member cookie value for this launch is in ${enrolled.path}`,
  );
  if (appOnly && !newSession)
    console.log(
      'The reused member session locks after its idle limit; if /member answers 401, restart with --new-session.',
    );
}

console.log(`PostgreSQL and MinIO keep running. To stop them: docker compose -p ${project} stop`);
const servers = instances.map((instance) => {
  const server = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  trackOwnedServer(server);
  let outputBytes = 0;
  for (const [stream, destination] of [
    [server.stdout, process.stdout],
    [server.stderr, process.stderr],
  ]) {
    stream.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes <= 1024 * 1024) destination.write(chunk);
      else if (!stopping) {
        console.error('Owned server output bound reached; stopping retained app handles.');
        stop().then(
          () => process.exit(1),
          () => console.error('Owned descendant custody unknown after output bound.'),
        );
      }
    });
  }
  server.stdin.end(JSON.stringify(instance));
  return server;
});

// Every server now has a retained handle and observed-close tracker.
bootstrapComplete = true;
console.log('To stop the staff app and any signer, type stop and press Enter.');
listenForStop(process.stdin, () => {
  stop().then(
    () => {
      console.log('All owned staff server handles closed.');
      process.exit(0);
    },
    (error) => console.error(error.message),
  );
});
setTimeout(
  () => {
    stop().then(
      () => process.exit(0),
      () => console.error('Owned descendant custody unknown after finite runtime.'),
    );
  },
  Math.max(1, deadlineAt - Date.now()),
);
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

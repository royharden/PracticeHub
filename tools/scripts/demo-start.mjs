// `pnpm demo:start`: claim or reuse this checkout's `ph` slot, prepare the launcher target, build,
// and start staff, member and administrator together in the background. No prompts.
// A second start on the same slot resumes the kept data with fresh sessions.
import { spawn, spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { locateDemo, requestStop, sameDatabaseSources } from './demo-host.mjs';
import { loadTarget, readJson, sanitizedEnvironment } from './local-staff/config.mjs';
import { prepareTarget, sourcePins } from './local-staff/prepare-target.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const maxRunSeconds = 8 * 60 * 60;

function fail(message) {
  console.error(`demo:start stopped: ${message}`);
  process.exit(1);
}

let demo;
try {
  demo = locateDemo(root, process.argv.slice(2));
} catch (error) {
  fail(error.message);
}
const { host, instance, runtimeDir, targetPath, pipe } = demo;

if (existsSync(demo.claimPath)) console.log(`Reusing the agent-ports claim ph/${instance}.`);
else {
  const claimed = spawnSync(
    host.tools.python,
    [
      host.tools.portsScript,
      'claim',
      '--project',
      'ph',
      '--instance',
      instance,
      '--owner',
      host.owner,
      '--kind',
      'demo',
      '--services',
      'db,sim,web,console,signer',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  if (claimed.status !== 0) fail(`port claim failed.\n${claimed.stdout}\n${claimed.stderr}`);
  console.log(`Claimed ph/${instance}.`);
}

// A completed first setup leaves staff-instance.json; from then on every start is a resume.
mkdirSync(runtimeDir, { recursive: true });
const resume = existsSync(join(runtimeDir, 'staff-instance.json'));
let target;
try {
  if (!existsSync(targetPath))
    prepareTarget(
      {
        runtime: runtimeDir,
        instance,
        owner: host.owner,
        subnet: host.subnet,
        maxRunSeconds,
        ...host.tools,
      },
      root,
    );
  const saved = readJson(targetPath);
  const pins = sourcePins(root);
  if (resume && !sameDatabaseSources(saved.sourcePins, pins))
    throw new Error(
      `the migrations or seeds in this checkout differ from the ones the kept database of ph/${instance} was built from. ` +
        'Check out the earlier commit to resume it, or give "instance" a new name in the host settings file for a fresh database (the old one is kept).',
    );
  // The owner is read again each start: a claim handed to another owner (`ports.py owner`) is
  // started by naming the new owner in the host settings file. The claim must still agree.
  writeFileSync(
    targetPath,
    JSON.stringify(
      { ...saved, owner: host.owner, subnet: host.subnet, tools: host.tools, sourcePins: pins },
      null,
      2,
    ) + '\n',
  );
  target = loadTarget(targetPath, root);
} catch (error) {
  fail(error.message);
}

const page = `http://127.0.0.1:${target.ports.web}`;
function printAddresses() {
  console.log(
    [
      `PracticeHub demo on ph/${instance} (synthetic data, loopback only):`,
      `  Home page        ${page}/`,
      `  Member portal    ${page}/member`,
      `                   cookie: ${join(runtimeDir, 'member-cookie.json')}`,
      `  Administrator    ${page}/api/activation-admin/console`,
      `                   cookie and CSRF value: ${join(runtimeDir, 'admin-cookie.json')}`,
      `  Log              ${join(runtimeDir, 'demo.log')}`,
      `Stop it with: pnpm demo:stop   (it also closes by itself after ${maxRunSeconds / 3600} hours)`,
    ].join('\n'),
  );
}
if ((await requestStop(pipe, { probeOnly: true })) !== null) {
  console.log('The demo is already running.');
  printAddresses();
  process.exit(0);
}

const env = sanitizedEnvironment(target, process.execPath);
function must(command, args, step) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0)
    fail(`${step} failed.\n${result.stdout ?? ''}\n${result.stderr ?? result.error?.message}`);
  return result.stdout;
}

if (resume) {
  // The app-only launcher starts no container and builds nothing, so both happen here.
  const names = [`${target.project}-db`, `${target.project}-sim`];
  console.log(`Starting the kept PostgreSQL and MinIO containers of ${target.project}...`);
  must(target.tools.docker, ['start', ...names], 'container start');
  // Generous waits throughout: on a busy machine a single Docker command has taken 90 seconds.
  const healthyBy = Date.now() + 10 * 60_000;
  for (;;) {
    const states = JSON.parse(
      must(target.tools.docker, ['container', 'inspect', ...names], 'container inspect'),
    ).map((item) => item.State);
    if (states.every((s) => s.Running && (!s.Health || s.Health.Status === 'healthy'))) break;
    if (Date.now() > healthyBy) fail('the kept containers did not become healthy in 10 minutes.');
    await sleep(1000);
  }
  console.log('Building...');
  for (const args of [
    ['--filter', '@practicehub/web', 'run', 'build'],
    ['--filter', '@practicehub/web', 'run', 'build:server'],
    ['--filter', '@practicehub/local-tools', 'run', 'build'],
  ])
    must(process.execPath, [target.tools.pnpm, ...args], 'build');
} else console.log('First start: building, migrating and seeding. This takes a few minutes...');

const logPath = join(runtimeDir, 'demo.log');
const log = openSync(logPath, 'w');
const keeper = spawn(
  process.execPath,
  [
    join(here, 'demo-keeper.mjs'),
    pipe,
    join(here, 'local-staff.mjs'),
    '--config',
    targetPath,
    '--member',
    '--activation-admin',
    ...(resume ? ['--app-only', '--new-session'] : ['--journey-activation']),
  ],
  { cwd: root, detached: true, windowsHide: true, stdio: ['ignore', log, log] },
);
let exited = null;
keeper.once('exit', (code) => (exited = code ?? 1));
keeper.once('error', (error) => fail(`could not start the background launcher: ${error.message}`));

const answers = () =>
  new Promise((resolveProbe) => {
    const request = get(`${page}/`, { timeout: 2000 }, (response) => {
      response.resume();
      resolveProbe(response.statusCode === 200);
    });
    request.once('timeout', () => request.destroy());
    request.once('error', () => resolveProbe(false));
  });
const readyBy = Date.now() + (resume ? 15 : 60) * 60_000;
while (!(await answers())) {
  if (exited !== null) {
    const tail = readFileSync(logPath, 'utf8').trimEnd().split(/\r?\n/).slice(-30).join('\n');
    fail(`the launcher exited with status ${exited} before the app answered.\n${tail}`);
  }
  if (Date.now() > readyBy)
    fail(`the app did not answer in time. See ${logPath}; close it with pnpm demo:stop.`);
  await sleep(1000);
}
keeper.unref();
printAddresses();
process.exit(0);

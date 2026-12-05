// `pnpm demo:stop`: close the app through its launcher, then stop this demo's two containers.
// The volumes stay, so the next `pnpm demo:start` resumes with the data.
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { listening, locateDemo, requestStop } from './demo-host.mjs';
import { loadTarget, sanitizedEnvironment } from './local-staff/config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function fail(message) {
  console.error(`demo:stop stopped: ${message}`);
  process.exit(1);
}

let demo;
let target;
try {
  demo = locateDemo(root, process.argv.slice(2));
  if (!existsSync(demo.targetPath)) {
    console.log('Nothing to stop: no demo has been started from this checkout.');
    process.exit(0);
  }
  target = loadTarget(demo.targetPath, root);
} catch (error) {
  fail(error.message);
}

const reply = await Promise.race([requestStop(demo.pipe), sleep(30_000, 'timeout')]);
if (reply === null) console.log('The app was not running.');
else if (reply === 'closed 0') console.log('The app closed.');
else
  fail(
    `the launcher did not confirm that the app closed (${reply}). See ${demo.runtimeDir}\\demo.log.`,
  );

const env = sanitizedEnvironment(target, process.execPath);
const docker = (args) => spawnSync(target.tools.docker, args, { cwd: root, env, encoding: 'utf8' });
const all = docker(['ps', '-a', '--format', '{{.Names}}']);
if (all.status !== 0) fail(`container inventory failed.\n${all.stderr}`);
const names = [`${target.project}-db`, `${target.project}-sim`].filter((name) =>
  all.stdout.split(/\r?\n/).includes(name),
);
if (names.length) {
  const stopped = docker(['stop', ...names]);
  if (stopped.status !== 0) fail(`container stop failed.\n${stopped.stderr}`);
  console.log(`Stopped ${names.join(' and ')}. Their volumes are kept.`);
} else console.log('No containers to stop.');

const { web, db, sim, console: minioConsole } = target.ports;
// Docker's port proxy lets go of a port a moment after `docker stop` returns, so ask again for
// up to ten seconds before calling a port open.
const closeBy = Date.now() + 10_000;
for (const port of [web, db, sim, minioConsole]) {
  while (await listening(port)) {
    if (Date.now() > closeBy) fail(`port ${port} is still open.`);
    await sleep(250);
  }
}
console.log(`Ports ${[web, db, sim, minioConsole].join(', ')} are closed.`);

// Record the stopped state in the ledger; the claim itself is kept for the next start.
const observed = spawnSync(
  target.tools.python,
  [target.tools.portsScript, 'observe', `ph/${target.instance}`],
  { cwd: root, encoding: 'utf8' },
);
if (observed.status !== 0)
  console.log(`Note: agent-ports observe did not succeed.\n${observed.stderr}`);
console.log('Start again with: pnpm demo:start');
process.exit(0);

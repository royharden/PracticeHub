// `node tools/scripts/demo-walkthrough.mjs --host <host settings file>`: what a new person would do
// by hand, scripted. Clone this checkout's commit into a new temporary folder, install, start the
// demo from empty, run one browser test against it, and stop it. Exits 0 only if every step did.
//
// The clone gets its own `ph` instance (a claim belongs to the folder it was made from), so the
// database is new on every run, and each run needs one free `ph` slot in the agent-ports ledger.
// Nothing is removed afterwards: the clone folder, the claim and the stopped containers with their
// volumes are listed at the end.
//
// Options: --host <file>       host settings to copy (default: this checkout's practicehub.local.json)
//          --subnet <cidr>     subnet for the walkthrough stack (default: the host file's; it must
//                              not be in use by another stack, including this checkout's own)
//          --instance <name>   instance name (default: walk-<time>)
//          --test <file>       browser test in apps/web (default: e2e/home.test.ts)
//          --store-dir <path>  pnpm store to install from (default: pnpm's own)
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { hostFileName, readHost } from './demo-host.mjs';
import { readJson } from './local-staff/config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const names = ['host', 'subnet', 'instance', 'test', 'store-dir'];

function fail(message) {
  console.error(`demo:walkthrough stopped: ${message}`);
  process.exit(1);
}

const options = {};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 2) {
  const name = argv[index].replace(/^--/, '');
  if (!argv[index].startsWith('--') || !names.includes(name) || argv[index + 1] === undefined)
    fail(`options are ${names.map((option) => `--${option} <value>`).join(', ')}`);
  options[name] = argv[index + 1];
}

const hostFile = resolve(options.host ?? join(root, hostFileName));
let tools;
let settings;
try {
  ({ tools } = readHost(hostFile));
  settings = readJson(hostFile);
} catch (error) {
  fail(error.message);
}
const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 14);
const instance = options.instance ?? `walk-${stamp}`;
const testFile = options.test ?? 'e2e/home.test.ts';

/** Run one step with its output shown; a failed step ends the walkthrough after the stop step. */
function step(title, command, args, cwd, env = process.env) {
  console.log(`\n== ${title}`);
  const started = Date.now();
  const result = spawnSync(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const output = result.stdout?.toString() ?? '';
  process.stdout.write(output);
  const ok = result.status === 0;
  console.log(
    `== ${title}: ${ok ? 'ok' : `FAILED (${result.error?.message ?? `exit ${result.status}`})`} in ${Math.round((Date.now() - started) / 1000)} s`,
  );
  return { ok, output };
}
const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });

const head = git(['rev-parse', 'HEAD'], root);
if (head.status !== 0) fail(`this checkout is not a Git repository.\n${head.stderr}`);
const commit = head.stdout.trim();
if (git(['status', '--porcelain'], root).stdout.trim() !== '')
  console.log('Note: uncommitted changes in this checkout are not part of the walkthrough.');

const clone = join(mkdtempSync(join(tmpdir(), 'ph-walk-')), 'PracticeHub');
const pnpm = (args) => [process.execPath, [tools.pnpm, ...args]];
let started = false;
let passed = false;

walk: {
  if (!step('clone', 'git', ['clone', '--no-hardlinks', '--no-checkout', root, clone], root).ok)
    break walk;
  if (!step(`check out ${commit.slice(0, 7)}`, 'git', ['checkout', '--detach', commit], clone).ok)
    break walk;
  writeFileSync(
    join(clone, hostFileName),
    JSON.stringify(
      // No runtimeDir: the clone must not share this checkout's runtime folder.
      {
        ...settings,
        ...tools,
        instance,
        subnet: options.subnet ?? settings.subnet,
        runtimeDir: undefined,
      },
      null,
      2,
    ) + '\n',
  );
  const install = ['install', '--frozen-lockfile', '--ignore-scripts'];
  if (options['store-dir']) install.push('--store-dir', resolve(options['store-dir']));
  if (!step('install', ...pnpm(install), clone).ok) break walk;

  started = true;
  const start = step('start', process.execPath, ['tools/scripts/demo-start.mjs'], clone);
  if (!start.ok) break walk;
  const home = /Home page\s+(http:\/\/127\.0\.0\.1:\d+)\//.exec(start.output)?.[1];
  if (home === undefined) {
    console.error('The start step did not print the home page address.');
    break walk;
  }
  passed = step(
    `browser test ${testFile} against ${home}`,
    ...pnpm(['exec', 'playwright', 'test', testFile]),
    join(clone, 'apps', 'web'),
    { ...process.env, PH_STAFF_JOURNEY_URL: home },
  ).ok;
}

// Always stop what was started, also after a failed start: it may have left containers up.
const stopped =
  !started || step('stop', process.execPath, ['tools/scripts/demo-stop.mjs'], clone).ok;

console.log(
  [
    '',
    `Walkthrough of ${commit.slice(0, 7)}: ${passed && stopped ? 'PASSED' : 'FAILED'}`,
    'Kept (nothing is removed):',
    `  clone      ${clone}`,
    ...(started
      ? [
          'If the start step got as far as making them:',
          `  claim      ph/${instance}   (free its ports with: ports.py release ph/${instance})`,
          `  containers ph-${instance}-db and ph-${instance}-sim, stopped, with their volumes`,
        ]
      : []),
  ].join('\n'),
);
process.exit(passed && stopped ? 0 : 1);

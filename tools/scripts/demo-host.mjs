// Shared by demo-start and demo-stop: the one host settings file, and where a checkout's demo lives.
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { readJson } from './local-staff/config.mjs';

export const hostFileName = 'practicehub.local.json';
const ledger = process.platform === 'win32' ? 'C:/agent-ports' : '/var/lib/agent-ports';
const isFile = (path) => existsSync(path) && statSync(path).isFile();

function onPath(names, env) {
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isAbsolute(candidate) && isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

// The launcher runs pnpm's JavaScript entry with its own Node, never the command wrapper.
function pnpmCli(env) {
  const wrapper = onPath(['pnpm.cmd', 'pnpm'], env);
  const cli = wrapper && join(dirname(wrapper), '..', 'pnpm', 'bin', 'pnpm.cjs');
  return cli && isFile(cli) ? resolve(cli) : undefined;
}

/** The host settings: `owner`, `subnet` and `portsScript` are required. `python`, `docker`,
 * `compose` and `pnpm` default to what PATH resolves; `instance` and `runtimeDir` are optional. */
export function readHost(path, env = process.env) {
  if (!existsSync(path))
    throw new Error(
      `host settings file not found: ${path}\n` +
        'Create it with {"owner": "<your agent-ports owner>", "subnet": "10.x.y.0/28", "portsScript": "<path to agent-ports scripts/ports.py>"} (see README, "Run").',
    );
  const host = readJson(path);
  for (const key of ['owner', 'subnet', 'portsScript']) {
    if (typeof host?.[key] !== 'string' || host[key] === '')
      throw new Error(`host settings: "${key}" is required in ${path}`);
  }
  const tools = {
    docker: host.docker ?? onPath(['docker.exe', 'docker'], env),
    compose: host.compose ?? onPath(['docker-compose.exe', 'docker-compose'], env),
    python: host.python ?? onPath(['python.exe', 'python3', 'python'], env),
    portsScript: host.portsScript,
    pnpm: host.pnpm ?? pnpmCli(env),
  };
  for (const [key, value] of Object.entries(tools)) {
    if (typeof value !== 'string' || !isAbsolute(value) || !isFile(value))
      throw new Error(
        `host settings: "${key}" was not found; set its absolute path in ${path} (got ${value ?? 'nothing on PATH'})`,
      );
  }
  return {
    owner: host.owner,
    subnet: host.subnet,
    instance: host.instance,
    runtimeDir: host.runtimeDir,
    tools,
  };
}

/** One demo per checkout: a claim's owner is bound to the folder it was made from, so the
 * default instance name is derived from the checkout path. */
export function locateDemo(root, argv = [], env = process.env) {
  const at = argv.indexOf('--host');
  if (argv.length !== (at < 0 ? 0 : 2) || (at >= 0 && at !== 0))
    throw new Error('the only option is --host <path to the host settings file>');
  const hostFile = resolve(at < 0 ? (env.PH_DEMO_HOST ?? join(root, hostFileName)) : argv[1]);
  const host = readHost(hostFile, env);
  const instance =
    host.instance ??
    `demo-${createHash('sha256').update(resolve(root).toLowerCase()).digest('hex').slice(0, 10)}`;
  const runtimeDir = resolve(
    host.runtimeDir ??
      join(env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'PracticeHub', instance),
  );
  return {
    host,
    instance,
    runtimeDir,
    targetPath: join(runtimeDir, 'target.json'),
    claimPath: join(ledger, 'instances', `ph--${instance}.json`),
    // Where demo-stop reaches the background keeper of this instance.
    pipe:
      process.platform === 'win32'
        ? `\\\\.\\pipe\\practicehub-${instance}`
        : join(runtimeDir, 'demo.sock'),
  };
}

/** A resumed database was built from the migrations and seeds pinned at its first start. Other
 * pinned files (package.json, the lockfile, the Compose files) may change between starts. */
export function sameDatabaseSources(savedPins, currentPins) {
  const sql = (pins) =>
    JSON.stringify(
      Object.entries(pins ?? {})
        .filter(([path]) => path.endsWith('.sql'))
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  return sql(savedPins) === sql(currentPins);
}

export function listening(port) {
  return new Promise((resolveProbe) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolveProbe(true);
    });
    socket.once('error', () => resolveProbe(false));
  });
}

/** Ask the keeper to close the app. Resolves null when no keeper is listening (the app is not
 * running), otherwise the keeper's reply once the launcher has exited: `closed <exit code>`. */
export function requestStop(pipe, { probeOnly = false } = {}) {
  return new Promise((resolveStop) => {
    const socket = connect(pipe);
    let reply = '';
    socket.once('error', () => resolveStop(null));
    socket.once('connect', () => {
      if (probeOnly) {
        socket.destroy();
        resolveStop('running');
      } else socket.write('stop\n');
    });
    socket.on('data', (chunk) => (reply += chunk));
    socket.once('close', () => resolveStop(reply.trim() || null));
  });
}

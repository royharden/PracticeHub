import { createHash } from 'node:crypto';
import process from 'node:process';
import { existsSync, readFileSync, statSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export function readJson(path) {
  const bytes = readFileSync(path, 'utf8');
  try {
    return JSON.parse(bytes.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('invalid JSON configuration');
  }
}

/** The caller is whoever owns the agent-ports claim for this `ph` slot, working from this
 * checkout (WP-GATE). No admission file or session id is read; a `sessionId` left in an older
 * target file is ignored. Every other target requirement is unchanged. */
export function validateTarget(config, claim, project, root) {
  const require = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  require(config?.schema === 1 && config.synthetic === true, 'explicit synthetic target required');
  require(/^ph$/.test(claim?.project) && project?.code === 'ph', 'PracticeHub ledger required');
  require(typeof claim.owner?.callsign === 'string' &&
    claim.owner.callsign !== '', 'agent-ports claim with a named owner required');
  require(/^[a-z0-9][a-z0-9-]{1,50}$/.test(config.instance ?? ''), 'invalid instance');
  require(claim.instance === config.instance &&
    !claim.legacy &&
    claim.mode === 'slot', 'fresh slot claim required');
  require(['reserved', 'up', 'stopped'].includes(
    claim.status,
  ), 'claim is held, unknown or released');
  require(config.owner === claim.owner.callsign &&
    claim.owner.cwd &&
    resolve(claim.owner.cwd).toLowerCase() ===
      resolve(config.sourceRoot).toLowerCase(), 'foreign owner/source');
  require(typeof root === 'string' &&
    resolve(config.sourceRoot).toLowerCase() ===
      resolve(root).toLowerCase(), 'foreign source root');
  require(claim.bind === '127.0.0.1', 'loopback claim required');
  require(claim.names.compose_project === `ph-${config.instance}`, 'invalid compose identity');
  require(project.block_start === 20000 && project.block_size === 100, 'unexpected PH block');
  const ports = ['db', 'sim', 'web', 'console', 'signer'].map((key) => claim.ports[key]);
  require(ports.every((p) => Number.isInteger(p) && p >= 20000 && p < 20100) &&
    new Set(ports).size === 5, 'invalid, duplicate or foreign port');
  require(config.instance !== 'sf2-d20-j005' &&
    !config.instance.startsWith('ph8'), 'legacy target forbidden');
  require(Number.isInteger(config.maxRunSeconds) &&
    config.maxRunSeconds >= 30 &&
    config.maxRunSeconds <= 43200, 'finite run duration (30–43200 seconds) required');
  require(/^10\.(\d{1,3})\.(\d{1,3})\.0\/28$/.test(config.subnet ?? '') &&
    config.subnet
      .split(/[./]/)
      .slice(0, 4)
      .every((v) => Number(v) <= 255), 'explicit private /28 subnet required');
  for (const key of ['docker', 'compose', 'python', 'portsScript', 'pnpm']) {
    require(typeof config.tools?.[key] === 'string' &&
      isAbsolute(config.tools[key]) &&
      existsSync(config.tools[key]) &&
      statSync(config.tools[key]).isFile(), `installed absolute tool required: ${key}`);
  }
  require(isAbsolute(config.runtimeDir ?? '') &&
    existsSync(config.runtimeDir) &&
    statSync(config.runtimeDir).isDirectory(), 'existing private runtime directory required');
  const runtime = resolve(config.runtimeDir).toLowerCase();
  const source = resolve(config.sourceRoot).toLowerCase();
  require(runtime !== source &&
    !runtime.startsWith(source + '/') &&
    !runtime.startsWith(source + '\\'), 'runtime directory must be outside the public checkout');
  require(config.sourcePins &&
    Object.keys(config.sourcePins).length > 0, 'approved source pins required');
  return {
    ...config,
    claim,
    ports: claim.ports,
    project: claim.names.compose_project,
    // Same rule as ports.py labels_for: the owner label is the id, or the callsign without one.
    ownerId: claim.owner.id || claim.owner.callsign,
    gateway: config.subnet.replace(/0\/28$/, '1'),
  };
}

export function verifyPins(root, pins, requiredPaths) {
  for (const path of requiredPaths) {
    if (!Object.hasOwn(pins, path)) throw new Error(`approved source pin missing: ${path}`);
  }
  for (const [path, expected] of Object.entries(pins)) {
    const absolute = resolve(root, path);
    if (!absolute.startsWith(resolve(root) + '/') && !absolute.startsWith(resolve(root) + '\\'))
      throw new Error('source pin outside repository');
    if (
      lstatSync(absolute).isSymbolicLink() ||
      realpathSync(absolute).toLowerCase() !== absolute.toLowerCase()
    )
      throw new Error('linked source input forbidden');
    const hash = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    if (hash !== expected) throw new Error(`approved source pin mismatch: ${path}`);
  }
}

/** `ledger` is the agent-ports directory; only tests pass another one. */
export function loadTarget(path, root, options) {
  if (!path || !isAbsolute(path)) throw new Error('use --config with an absolute target JSON path');
  return resolveClaimedTarget(readJson(path), root, options);
}

export function resolveClaimedTarget(
  config,
  root,
  { ledger = process.platform === 'win32' ? 'C:/agent-ports' : '/var/lib/agent-ports' } = {},
) {
  if (typeof config.instance !== 'string' || !/^[a-z0-9][a-z0-9-]{1,50}$/.test(config.instance))
    throw new Error('invalid instance');
  const claimPath = join(ledger, 'instances', `ph--${config.instance}.json`);
  if (!existsSync(claimPath)) throw new Error(`no agent-ports claim for ph/${config.instance}`);
  const claim = readJson(claimPath);
  const project = readJson(join(ledger, 'projects', 'ph.json'));
  return validateTarget(config, claim, project, root);
}

/** The time one launcher command may take, in milliseconds: ten minutes unless
 * PH_LOCAL_STAFF_CMD_TIMEOUT_MS names another positive whole number. The launch deadline still
 * ends a command sooner. */
export function commandLimit(setting) {
  if (setting === undefined || setting === '') return 10 * 60_000;
  if (!/^[1-9]\d{0,8}$/.test(setting))
    throw new Error(
      'PH_LOCAL_STAFF_CMD_TIMEOUT_MS must be a positive whole number of milliseconds',
    );
  return Number(setting);
}

export function sanitizedEnvironment(target, nodePath) {
  // Explicit allowlist: no inherited dotenv, npm settings, Docker context or service credentials.
  return {
    SystemRoot: process.env.SystemRoot ?? '',
    WINDIR: process.env.WINDIR ?? '',
    COMSPEC: process.env.COMSPEC ?? '',
    TEMP: target.runtimeDir,
    TMP: target.runtimeDir,
    USERPROFILE: target.runtimeDir,
    HOME: target.runtimeDir,
    APPDATA: target.runtimeDir,
    LOCALAPPDATA: target.runtimeDir,
    PATH: [
      dirname(nodePath),
      dirname(target.tools.docker),
      join(process.env.SystemRoot ?? '', 'System32'),
    ].join(process.platform === 'win32' ? ';' : ':'),
    DOCKER_CONFIG: join(target.runtimeDir, 'docker'),
    DOCKER_HOST:
      process.platform === 'win32'
        ? 'npipe:////./pipe/dockerDesktopLinuxEngine'
        : 'unix:///var/run/docker.sock',
    COREPACK_ENABLE_NETWORK: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
    CI: 'true',
    npm_config_userconfig: join(target.runtimeDir, 'npmrc'),
    npm_config_globalconfig: join(target.runtimeDir, 'npmrc-global'),
    npm_config_manage_package_manager_versions: 'false',
    npm_config_engine_strict: 'true',
    PH_COMPOSE_PROJECT: target.project,
    PH_INSTANCE: target.instance,
    PH_OWNER: target.ownerId,
    PH_DB_PORT: String(target.ports.db),
    PH_MINIO_PORT: String(target.ports.sim),
    PH_CONSOLE_PORT: String(target.ports.console),
    PH_SUBNET: target.subnet,
    PH_GATEWAY: target.gateway,
  };
}

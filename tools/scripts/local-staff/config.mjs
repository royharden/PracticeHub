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

export function validateCaller(admission, sessionId, root) {
  const seats = admission?.seats?.filter((seat) => seat.session_id === sessionId) ?? [];
  if (
    admission?.project_id !== 'practicehub' ||
    seats.length !== 1 ||
    resolve(admission.source_root).toLowerCase() !== resolve(root).toLowerCase()
  )
    throw new Error('trusted project/session admission required');
  const seat = seats[0];
  if (seat.role !== 'DL' || seat.status !== 'admitted' || !seat.actor_id || !seat.callsign)
    throw new Error('current admitted builder required');
  return seat;
}

export function validateTarget(config, claim, project, sessionId, admittedCaller) {
  const require = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  require(config?.schema === 1 && config.synthetic === true, 'explicit synthetic target required');
  require(typeof sessionId === 'string' &&
    sessionId === config.sessionId, 'exact own session required');
  require(/^ph$/.test(claim.project) && project.code === 'ph', 'PracticeHub ledger required');
  require(admittedCaller?.session_id === sessionId &&
    admittedCaller.callsign === claim.owner.callsign &&
    admittedCaller.role === 'DL' &&
    admittedCaller.status === 'admitted', 'ledger owner must match actual admitted caller');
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
    config.maxRunSeconds <= 1800, 'finite run duration (30–1800 seconds) required');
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
    ownerId: claim.owner.id,
    gateway: config.subnet.replace(/0\/28$/, '1'),
  };
}

/** Pilot mode (`--pilot`, allowed by Roy's decision D1 = A): the caller is whoever holds the
 * agent-ports claim, instead of a seat in the Factory admission file. Every target check still
 * runs against that caller, so a target owned by someone else, a claim made from another
 * source root, or a non-loopback claim refuses exactly as in default mode. */
export function validatePilotTarget(config, claim, project, root) {
  const callsign = claim?.owner?.callsign;
  if (typeof callsign !== 'string' || callsign === '')
    throw new Error('pilot mode needs an agent-ports claim with a named owner');
  const sessionId = `pilot:${callsign}`;
  const caller = { session_id: sessionId, callsign, role: 'DL', status: 'admitted' };
  const target = validateTarget(config, claim, project, sessionId, caller);
  if (resolve(config.sourceRoot).toLowerCase() !== resolve(root).toLowerCase())
    throw new Error('foreign source root');
  // Same rule as ports.py labels_for: the owner label is the id, or the callsign without one.
  return { ...target, ownerId: claim.owner.id || callsign, pilot: true };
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

export function loadTarget(path, root, sessionId, { pilot = false } = {}) {
  if (!path || !isAbsolute(path))
    throw new Error('use --config with an absolute admitted target JSON path');
  const config = readJson(path);
  if (typeof config.instance !== 'string' || !/^[a-z0-9][a-z0-9-]{1,50}$/.test(config.instance))
    throw new Error('invalid instance');
  const ledger = process.platform === 'win32' ? 'C:/agent-ports' : '/var/lib/agent-ports';
  const claim = readJson(join(ledger, 'instances', `ph--${config.instance}.json`));
  const project = readJson(join(ledger, 'projects', 'ph.json'));
  if (pilot) return validatePilotTarget(config, claim, project, root);
  // Machine-installed authority; its path cannot be selected by editable target configuration.
  const admissionPath =
    process.platform === 'win32'
      ? 'C:/SoftwareFactory/admissions/practicehub/current.json'
      : '/var/lib/software-factory/admissions/practicehub/current.json';
  const caller = validateCaller(readJson(admissionPath), sessionId, root);
  const target = validateTarget(config, claim, project, sessionId, caller);
  if (resolve(config.sourceRoot).toLowerCase() !== resolve(root).toLowerCase())
    throw new Error('foreign source root');
  return target;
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

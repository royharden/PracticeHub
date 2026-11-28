/**
 * Owned-target mode for `migrate`, `seed`, `up` and `test-db`.
 *
 * The caller is whoever owns the agent-ports claim for a `ph` slot made from this checkout.
 * `PRACTICEHUB_LOCAL_TARGET` names the same target file `local:staff` uses. Every command
 * validates the target against the ledger, the source pins and the live port check before
 * any effect, and then acts only on the labelled `ph-<instance>-db` container.
 *
 * The ownership rules are a TypeScript port of `tools/scripts/local-staff/config.mjs`.
 * `tools/scripts/local-staff/ownership-cases.json` is the shared contract: both test suites
 * run every row, so the two copies cannot drift unnoticed.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  activePsqlSql,
  discoverMigrations,
  psqlArguments,
  runMigrationsAsync,
  verifyMigrationSources,
  type ExecutionResult,
  type Migration,
} from './migrations.js';

export const ownedTargetRequired =
  'Owned local target required: set PRACTICEHUB_LOCAL_TARGET to a target matching your agent-ports claim; no commands issued';

export const ownedActions = ['migrate', 'seed', 'up', 'provision', 'test-db'] as const;

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const toolKeys = ['docker', 'compose', 'python', 'portsScript', 'pnpm'] as const;
const portKeys = ['db', 'sim', 'web', 'console', 'signer'] as const;
type ToolKey = (typeof toolKeys)[number];
type PortKey = (typeof portKeys)[number];
const instancePattern = /^[a-z0-9][a-z0-9-]{1,50}$/;

export interface OwnedTarget {
  readonly instance: string;
  readonly owner: string;
  /** Same rule as ports.py labels_for: the owner label is the id, or the callsign without one. */
  readonly ownerId: string;
  readonly sourceRoot: string;
  readonly runtimeDir: string;
  readonly maxRunSeconds: number;
  readonly subnet: string;
  readonly gateway: string;
  /** Compose project, `ph-<instance>`. */
  readonly project: string;
  readonly tools: Readonly<Record<ToolKey, string>>;
  readonly ports: Readonly<Record<PortKey, number>>;
  readonly sourcePins: Readonly<Record<string, string>>;
}

const samePath = (a: string, b: string): boolean =>
  resolve(a).toLowerCase() === resolve(b).toLowerCase();

/** Pure rule set; order and messages match the launcher's validator. */
export function validateOwnedTarget(
  configValue: unknown,
  claimValue: unknown,
  projectValue: unknown,
  root: string,
): OwnedTarget {
  const require = (ok: boolean, message: string): void => {
    if (!ok) throw new Error(message);
  };
  const config = record(configValue);
  const claim = record(claimValue);
  const project = record(projectValue);
  const owner = record(claim['owner']);
  const names = record(claim['names']);
  const claimPorts = record(claim['ports']);
  const configTools = record(config['tools']);

  require(config['schema'] === 1 &&
    config['synthetic'] === true, 'explicit synthetic target required');
  require(claim['project'] === 'ph' && project['code'] === 'ph', 'PracticeHub ledger required');
  const callsign = text(owner['callsign']);
  require(callsign !== '', 'agent-ports claim with a named owner required');
  const instance = text(config['instance']);
  require(instancePattern.test(instance), 'invalid instance');
  require(claim['instance'] === instance &&
    !claim['legacy'] &&
    claim['mode'] === 'slot', 'fresh slot claim required');
  require(['reserved', 'up', 'stopped'].includes(
    text(claim['status']),
  ), 'claim is held, unknown or released');
  const sourceRoot = text(config['sourceRoot']);
  const claimCwd = text(owner['cwd']);
  require(config['owner'] === callsign &&
    claimCwd !== '' &&
    sourceRoot !== '' &&
    samePath(claimCwd, sourceRoot), 'foreign owner/source');
  require(samePath(sourceRoot, root), 'foreign source root');
  require(claim['bind'] === '127.0.0.1', 'loopback claim required');
  require(names['compose_project'] === `ph-${instance}`, 'invalid compose identity');
  require(project['block_start'] === 20000 && project['block_size'] === 100, 'unexpected PH block');
  const ports = portKeys.map((key) => claimPorts[key]);
  require(ports.every(
    (p) => typeof p === 'number' && Number.isInteger(p) && p >= 20000 && p < 20100,
  ) && new Set(ports).size === portKeys.length, 'invalid, duplicate or foreign port');
  require(instance !== 'sf2-d20-j005' && !instance.startsWith('ph8'), 'legacy target forbidden');
  const maxRunSeconds = config['maxRunSeconds'];
  require(typeof maxRunSeconds === 'number' &&
    Number.isInteger(maxRunSeconds) &&
    maxRunSeconds >= 30 &&
    maxRunSeconds <= 1800, 'finite run duration (30–1800 seconds) required');
  const subnet = text(config['subnet']);
  require(/^10\.(\d{1,3})\.(\d{1,3})\.0\/28$/.test(subnet) &&
    subnet
      .split(/[./]/)
      .slice(0, 4)
      .every((v) => Number(v) <= 255), 'explicit private /28 subnet required');
  for (const key of toolKeys) {
    const tool = text(configTools[key]);
    require(isAbsolute(tool) &&
      existsSync(tool) &&
      statSync(tool).isFile(), `installed absolute tool required: ${key}`);
  }
  const runtimeDir = text(config['runtimeDir']);
  require(isAbsolute(runtimeDir) &&
    existsSync(runtimeDir) &&
    statSync(runtimeDir).isDirectory(), 'existing private runtime directory required');
  const runtime = resolve(runtimeDir).toLowerCase();
  const source = resolve(sourceRoot).toLowerCase();
  require(runtime !== source &&
    !runtime.startsWith(source + '/') &&
    !runtime.startsWith(source + '\\'), 'runtime directory must be outside the public checkout');
  const pins = record(config['sourcePins']);
  require(Object.keys(pins).length > 0 &&
    Object.values(pins).every((v) => typeof v === 'string'), 'approved source pins required');
  const ownerId = text(owner['id']) || callsign;
  return {
    instance,
    owner: callsign,
    ownerId,
    sourceRoot,
    runtimeDir,
    maxRunSeconds: maxRunSeconds as number,
    subnet,
    gateway: subnet.replace(/0\/28$/, '1'),
    project: `ph-${instance}`,
    tools: Object.fromEntries(toolKeys.map((key) => [key, text(configTools[key])])) as Record<
      ToolKey,
      string
    >,
    ports: Object.fromEntries(portKeys.map((key) => [key, claimPorts[key]])) as Record<
      PortKey,
      number
    >,
    sourcePins: pins as Record<string, string>,
  };
}

function readJson(path: string, missing: string): unknown {
  let bytes: string;
  try {
    bytes = readFileSync(path, 'utf8');
  } catch {
    throw new Error(missing);
  }
  try {
    return JSON.parse(bytes.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('invalid JSON configuration');
  }
}

/** Machine ledger; its path cannot be selected by the target file or the environment. */
export const agentPortsLedger =
  process.platform === 'win32' ? 'C:/agent-ports' : '/var/lib/agent-ports';

/**
 * Reads the target and its claim. `ledgerDir` exists for tests only: no caller in this package
 * passes a value taken from the target file or the environment.
 */
export function loadOwnedTarget(
  path: string | undefined,
  root: string,
  ledgerDir: string = agentPortsLedger,
): OwnedTarget {
  if (!path) throw new Error(ownedTargetRequired);
  if (!isAbsolute(path))
    throw new Error(
      'Owned local target required: PRACTICEHUB_LOCAL_TARGET must be an absolute path',
    );
  const config = record(readJson(path, 'owned local target file is not readable'));
  const instance = text(config['instance']);
  if (!instancePattern.test(instance)) throw new Error('invalid instance');
  const claim = readJson(
    join(ledgerDir, 'instances', `ph--${instance}.json`),
    `no agent-ports claim for ph/${instance}`,
  );
  const project = readJson(join(ledgerDir, 'projects', 'ph.json'), 'PracticeHub ledger required');
  return validateOwnedTarget(config, claim, project, root);
}

/** Every pin must match its file, and every required path must be pinned. */
export function verifyOwnedPins(
  root: string,
  pins: Readonly<Record<string, string>>,
  requiredPaths: readonly string[],
): void {
  for (const path of requiredPaths)
    if (!Object.hasOwn(pins, path)) throw new Error(`approved source pin missing: ${path}`);
  const base = resolve(root);
  for (const [path, expected] of Object.entries(pins)) {
    const absolute = resolve(root, path);
    if (!absolute.startsWith(base + '/') && !absolute.startsWith(base + '\\'))
      throw new Error('source pin outside repository');
    let linked: boolean;
    try {
      linked =
        lstatSync(absolute).isSymbolicLink() ||
        realpathSync(absolute).toLowerCase() !== absolute.toLowerCase();
    } catch {
      throw new Error(`approved source pin mismatch: ${path}`);
    }
    if (linked) throw new Error('linked source input forbidden');
    const hash = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    if (hash !== expected) throw new Error(`approved source pin mismatch: ${path}`);
  }
}

export interface OwnedRunOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly input?: Buffer | string;
}
export type OwnedProcessTransport = (
  command: string,
  args: readonly string[],
  options: OwnedRunOptions,
) => Promise<ExecutionResult>;

const outputLimit = 4 * 1024 * 1024;
const boundReached = 'command time/output bound reached; effect requires inspection';

/** Bounded child process without a shell; the same shape as the launcher's runner. */
export const spawnOwnedProcess: OwnedProcessTransport = (command, args, options) =>
  new Promise((resolveRun, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let exceeded = false;
    const stop = (): void => {
      exceeded = true;
      child.kill();
    };
    const timer = setTimeout(stop, options.timeoutMs);
    const collect = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      if (stdout.length + stderr.length + chunk.length > outputLimit) return stop();
      if (stream === 'stdout') stdout += chunk.toString('utf8');
      else stderr += chunk.toString('utf8');
    };
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, 'stdout'));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, 'stderr'));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveRun({
        status: exceeded ? 1 : status,
        stdout,
        stderr: exceeded ? boundReached : stderr,
      });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
  });

/** Explicit allowlist: no inherited dotenv, npm settings, Docker context or service credentials. */
export function ownedEnvironment(
  target: OwnedTarget,
  nodePath: string,
  ambient: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const systemRoot = ambient['SystemRoot'] ?? '';
  return {
    SystemRoot: systemRoot,
    WINDIR: ambient['WINDIR'] ?? '',
    COMSPEC: ambient['COMSPEC'] ?? '',
    TEMP: target.runtimeDir,
    TMP: target.runtimeDir,
    USERPROFILE: target.runtimeDir,
    HOME: target.runtimeDir,
    APPDATA: target.runtimeDir,
    LOCALAPPDATA: target.runtimeDir,
    PATH: [dirname(nodePath), dirname(target.tools.docker), join(systemRoot, 'System32')].join(
      process.platform === 'win32' ? ';' : ':',
    ),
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

function hostPath(path: string): string {
  // Docker Desktop's Linux engine exposes the same Windows bind through this prefix.
  const windows = path.replace(
    /^\/run\/desktop\/mnt\/host\/([a-z])\//,
    (_, drive: string) => `${drive}:/`,
  );
  return resolve(windows).replaceAll('\\', '/').toLowerCase();
}

const dataMount = '/var/lib/postgresql/data';
const initMount = '/docker-entrypoint-initdb.d';

/**
 * "Never a database it did not create": the container must carry this target's owner labels,
 * publish exactly 127.0.0.1:<claimed db port>, and mount only the project's own data volume
 * and the checkout's read-only init directory.
 */
export function validateOwnedDatabase(
  inspected: unknown,
  target: OwnedTarget,
  root: string,
  requireRunning: boolean,
): void {
  const item = record(inspected);
  const labels = record(record(item['Config'])['Labels']);
  if (
    labels['agentports.project'] !== 'ph' ||
    labels['agentports.instance'] !== target.instance ||
    labels['agentports.owner'] !== target.ownerId ||
    labels['com.docker.compose.project'] !== target.project ||
    labels['com.docker.compose.service'] !== 'app-postgres'
  )
    throw new Error(`database container ${target.project}-db lacks this target's owner labels`);
  const bindings = record(record(item['HostConfig'])['PortBindings']);
  const published = bindings['5432/tcp'];
  if (Object.keys(bindings).length !== 1 || !Array.isArray(published) || published.length !== 1)
    throw new Error('database container must publish exactly one port, 5432/tcp');
  const binding = record(published[0]);
  if (binding['HostIp'] !== '127.0.0.1')
    throw new Error('database container is published on another host address');
  if (binding['HostPort'] !== String(target.ports.db))
    throw new Error('database container is published on a port other than the claimed db port');
  const mounts = Array.isArray(item['Mounts']) ? item['Mounts'].map(record) : [];
  const data = mounts.find((m) => m['Destination'] === dataMount);
  const init = mounts.find((m) => m['Destination'] === initMount);
  if (
    mounts.length !== 2 ||
    data?.['Type'] !== 'volume' ||
    data['Name'] !== `${target.project}_app-postgres-data` ||
    init?.['Type'] !== 'bind' ||
    init['RW'] !== false ||
    hostPath(text(init['Source'])) !== hostPath(join(root, 'infra/postgres/init'))
  )
    throw new Error("database container mounts a volume that is not the project's own");
  if (requireRunning && record(item['State'])['Running'] !== true)
    throw new Error('owned database container is not running; start it with local:up');
}

export interface OwnedCliDependencies {
  /** Ambient environment; only PRACTICEHUB_LOCAL_TARGET and three Windows basics are read. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly root: string;
  readonly seedPaths: readonly string[];
  readonly run?: OwnedProcessTransport;
  /** Tests only. Never taken from the target file or the environment. */
  readonly ledgerDir?: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly nodePath?: string;
}

const tail = (value: string): string => value.trim().split(/\r?\n/).slice(-20).join('\n');
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export function createOwnedCli(dependencies: OwnedCliDependencies) {
  const transport = dependencies.run ?? spawnOwnedProcess;
  const now = dependencies.now ?? Date.now;
  const log = dependencies.log ?? ((line: string) => console.log(line));
  const nodePath = dependencies.nodePath ?? process.execPath;
  const root = dependencies.root;

  async function main(argv: readonly string[]): Promise<void> {
    const action = argv[0];
    if (!(ownedActions as readonly string[]).includes(action ?? ''))
      throw new Error(`Unsupported owned local action: ${action ?? '(missing)'}`);
    const packageName = argv[1] ?? '';
    if (action === 'test-db' && !/^@practicehub\/[a-z0-9][a-z0-9-]*$/.test(packageName))
      throw new Error('usage: test-db @practicehub/<package>; no commands issued');
    // A stray argument (a host:port, a second package) is never silently ignored.
    if (argv.length > (action === 'test-db' ? 2 : 1))
      throw new Error(
        `usage: ${action}${action === 'test-db' ? ' @practicehub/<package>' : ''} takes no further arguments; no commands issued`,
      );

    // 1. Static ownership rules against the ledger.
    const target = loadOwnedTarget(
      dependencies.env['PRACTICEHUB_LOCAL_TARGET'],
      root,
      dependencies.ledgerDir,
    );
    const deadlineAt = now() + target.maxRunSeconds * 1000;
    const env = ownedEnvironment(target, nodePath, dependencies.env);

    // 2. Source pins, and whole-batch SQL validation, before any process is started.
    const migrations = discoverMigrations(root);
    const initDir = 'infra/postgres/init';
    const initFiles = readdirSync(join(root, initDir)).map((name) => `${initDir}/${name}`);
    const requiredPins = [
      'compose.yaml',
      'compose.staff-local.yaml',
      ...migrations.map((m) => m.path),
      ...initFiles,
      ...dependencies.seedPaths,
    ];
    const seeds = dependencies.seedPaths.map((path) => ({
      path,
      sql: readFileSync(join(root, path)),
    }));
    const verifySources = (): void => {
      verifyOwnedPins(root, target.sourcePins, requiredPins);
      // The bytes held in memory are the pinned ones, not a later re-read.
      for (const held of [...migrations, ...seeds.map((s) => ({ ...s, sha256: sha256(s.sql) }))])
        if (target.sourcePins[held.path] !== held.sha256)
          throw new Error(`approved source pin mismatch: ${held.path}`);
    };
    verifySources();
    for (const migration of migrations) activePsqlSql(migration.bytes.toString('utf8'));
    for (const seed of seeds) activePsqlSql(seed.sql.toString('utf8'));

    const call = (
      command: string,
      args: readonly string[],
      input?: Buffer | string,
      timeoutMs = 110000,
      environment: Readonly<Record<string, string>> = env,
    ): Promise<ExecutionResult> => {
      const remaining = deadlineAt - now();
      if (remaining <= 0)
        throw new Error(
          'finite run deadline (maxRunSeconds) reached; effect requires inspection, no further command issued',
        );
      return transport(command, args, {
        cwd: root,
        env: environment,
        timeoutMs: Math.min(timeoutMs, remaining),
        ...(input === undefined ? {} : { input }),
      });
    };
    const required = (result: ExecutionResult, step: string): ExecutionResult => {
      if (result.status !== 0)
        throw new Error(`${step} failed\n${tail(result.stdout)}\n${tail(result.stderr)}`);
      return result;
    };

    // 3. Live agent-ports check (read-only).
    required(
      await call(target.tools.python, [target.tools.portsScript, 'check', `ph/${target.instance}`]),
      'live agent-ports check',
    );

    // Only a dedicated empty Docker config is consumed, never inherited credentials.
    mkdirSync(join(target.runtimeDir, 'docker'), { recursive: true });
    for (const [name, content] of [
      ['docker/config.json', '{}'],
      ['npmrc', 'manage-package-manager-versions=false\nengine-strict=true\n'],
      ['npmrc-global', ''],
      ['compose.env', ''],
    ] as const) {
      const path = join(target.runtimeDir, name);
      if (existsSync(path) && readFileSync(path, 'utf8') !== content)
        throw new Error(`non-sanitized task config: ${name}`);
      writeFileSync(path, content, { flag: 'w' });
    }
    const compose = [
      '--env-file',
      join(target.runtimeDir, 'compose.env'),
      '-p',
      target.project,
      '--project-directory',
      root,
      '-f',
      join(root, 'compose.yaml'),
      '-f',
      join(root, 'compose.staff-local.yaml'),
    ];
    const container = `${target.project}-db`;
    const labelsMatch = (labels: Json): boolean =>
      labels['agentports.project'] === 'ph' &&
      labels['agentports.instance'] === target.instance &&
      labels['agentports.owner'] === target.ownerId;

    // 4. The database container this target created, and nothing else.
    async function inspectDatabase(requireRunning: boolean): Promise<boolean> {
      const result = await call(target.tools.docker, ['container', 'inspect', container]);
      if (result.status !== 0) return false;
      let items: unknown;
      try {
        items = JSON.parse(result.stdout);
      } catch {
        throw new Error('database container inspection is not readable');
      }
      if (!Array.isArray(items) || items.length !== 1)
        throw new Error('database container inspection is not readable');
      validateOwnedDatabase(items[0], target, root, requireRunning);
      return true;
    }
    async function requireDatabase(): Promise<void> {
      if (!(await inspectDatabase(true)))
        throw new Error(`owned database container ${container} not found; start it with local:up`);
    }

    const psql = (sql: Buffer | string): Promise<ExecutionResult> =>
      call(
        target.tools.compose,
        [
          ...compose,
          'exec',
          '-T',
          'app-postgres',
          'psql',
          '-U',
          'practicehub',
          '-d',
          'practicehub',
          ...psqlArguments,
        ],
        sql,
      );

    async function migrate(): Promise<void> {
      verifySources();
      const report = await runMigrationsAsync(migrations as readonly Migration[], psql);
      verifyMigrationSources(root, migrations);
      log(
        `migrations applied=${report.applied} skipped=${report.skipped} total=${report.total} manifest=${report.manifestSha256}`,
      );
    }

    switch (action) {
      case 'migrate':
        await requireDatabase();
        await migrate();
        break;
      case 'seed':
        await requireDatabase();
        await migrate();
        for (const seed of seeds) {
          required(await psql(seed.sql), `Seed SQL ${seed.path}`);
          log(`seeded ${seed.path}`);
        }
        break;
      case 'up':
      case 'provision': {
        const resolved = record(
          JSON.parse(
            required(
              await call(target.tools.compose, [...compose, 'config', '--format', 'json']),
              'resolved Compose configuration',
            ).stdout,
          ),
        );
        const image = text(record(record(resolved['services'])['app-postgres'])['image']);
        if (!image) throw new Error('resolved Compose configuration has no app-postgres image');
        required(
          await call(target.tools.docker, ['image', 'inspect', image]),
          'installed pinned app-postgres image (no automatic pull)',
        );
        // A retained container or volume must already be this target's own.
        await inspectDatabase(false);
        const volume = `${target.project}_app-postgres-data`;
        const retained = await call(target.tools.docker, ['volume', 'inspect', volume]);
        if (retained.status === 0) {
          const items: unknown = JSON.parse(retained.stdout);
          if (!Array.isArray(items) || !labelsMatch(record(record(items[0])['Labels'])))
            throw new Error(`foreign volume: ${volume}`);
        }
        verifySources();
        required(
          await call(target.tools.compose, [
            ...compose,
            'up',
            '--detach',
            '--pull',
            'never',
            '--no-build',
            '--wait',
            '--wait-timeout',
            '90',
            '--no-recreate',
            'app-postgres',
          ]),
          'compose up app-postgres',
        );
        await requireDatabase();
        log(`up project=${target.project} db=127.0.0.1:${target.ports.db} owner=${target.ownerId}`);
        break;
      }
      case 'test-db': {
        await requireDatabase();
        const port = String(target.ports.db);
        const result = await call(
          nodePath,
          // pnpm's default dependency check would run `pnpm install` against the shared
          // checkout from this private environment. An owned DB-test entry never installs.
          [
            target.tools.pnpm,
            '--config.verify-deps-before-run=false',
            '--filter',
            packageName,
            'run',
            'test:db',
          ],
          undefined,
          target.maxRunSeconds * 1000,
          // Set by the tool: the module tests cannot be pointed elsewhere through this entry.
          { ...env, PRACTICEHUB_DB_HOST: '127.0.0.1', PRACTICEHUB_DB_PORT: port },
        );
        log(result.stdout.trimEnd());
        if (result.status !== 0)
          throw new Error(
            `test:db failed for ${packageName} on 127.0.0.1:${port}\n${tail(result.stderr)}`,
          );
        log(`test-db package=${packageName} db=127.0.0.1:${port} exit=0`);
        break;
      }
    }
  }

  return { main };
}

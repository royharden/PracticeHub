import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveClaimedTarget } from './config.mjs';

/** SHA-256 pins of the launcher's approved inputs, after comparing the exact checkout bytes to
 * the committed blobs at HEAD. */
export function sourcePins(root) {
  const pins = {};
  const required = ['compose.yaml', 'compose.staff-local.yaml', 'package.json', 'pnpm-lock.yaml'];
  const files = execFileSync(
    'git',
    ['ls-tree', '-rz', 'HEAD', '--', ...required, 'modules', 'infra/postgres'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  )
    .split('\0')
    .filter(Boolean);
  for (const entry of files) {
    const [metadata, path] = entry.split('\t');
    if (
      !required.includes(path) &&
      !/^(modules\/[^/]+\/migrations|infra\/postgres)\/.+\.sql$/.test(path)
    )
      continue;
    const [mode, type, blob] = metadata.split(' ');
    const file = join(root, path);
    if (
      type !== 'blob' ||
      mode !== '100644' ||
      !lstatSync(file).isFile() ||
      realpathSync(file).toLowerCase() !== file.toLowerCase()
    ) {
      throw new Error(`Expected regular committed input: ${path}`);
    }
    const bytes = readFileSync(file);
    const gitHash = createHash(blob.length === 40 ? 'sha1' : 'sha256')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex');
    if (gitHash !== blob) throw new Error(`Checkout bytes differ from HEAD: ${path}`);
    pins[path] = createHash('sha256').update(bytes).digest('hex');
  }
  return pins;
}

export function prepareTarget(values, root, options) {
  if (!isAbsolute(values.runtime))
    throw new Error('Private --runtime must be an absolute directory');
  const runtimeDir = realpathSync(values.runtime);
  if (readdirSync(runtimeDir).length) throw new Error('Private runtime directory must be empty');

  const config = {
    schema: 1,
    synthetic: true,
    requireFreshStorage: true,
    instance: values.instance,
    owner: values.owner,
    sourceRoot: root,
    runtimeDir,
    maxRunSeconds: values.maxRunSeconds ?? 1800,
    subnet: values.subnet,
    tools: Object.fromEntries(
      ['docker', 'compose', 'python', 'portsScript', 'pnpm'].map((key) => [key, values[key]]),
    ),
    sourcePins: sourcePins(root),
  };
  resolveClaimedTarget(config, root, options);
  const output = join(runtimeDir, 'target.json');
  writeFileSync(output, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return output;
}

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const names = [
    'instance',
    'owner',
    'runtime',
    'subnet',
    'docker',
    'compose',
    'python',
    'portsScript',
    'pnpm',
  ];
  const { values } = parseArgs({
    options: Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
  });
  for (const name of names) {
    if (!values[name]) throw new Error(`Missing --${name}`);
  }
  process.stdout.write(`Prepared ${prepareTarget(values, root)}\n`);
}

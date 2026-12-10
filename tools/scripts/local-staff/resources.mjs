import assert from 'node:assert/strict';
import { resolve } from 'node:path';

function envMap(values = []) {
  return Object.fromEntries(
    values.map((entry) => {
      const at = entry.indexOf('=');
      return [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );
}

function hostPath(path) {
  // Docker Desktop's Linux engine exposes the same Windows bind through this prefix.
  const windows = path.replace(/^\/run\/desktop\/mnt\/host\/([a-z])\//, (_, drive) => `${drive}:/`);
  return resolve(windows).replaceAll('\\', '/').toLowerCase();
}

/** The first container, other than this target's own two, that publishes one of the target's
 * host ports, running or not. `items` is `docker container inspect` output. Used when the
 * agent-ports check could not reach Docker within its own short limit and so could not say
 * who holds the ports. Returns `{ name, port }` or undefined. */
export function foreignPortHolder(items, target) {
  const own = [`/${target.project}-db`, `/${target.project}-sim`];
  const claimed = new Set(Object.values(target.ports).map(String));
  for (const item of items) {
    if (own.includes(item.Name)) continue;
    const bindings = [
      ...Object.values(item.HostConfig?.PortBindings ?? {}),
      ...Object.values(item.NetworkSettings?.Ports ?? {}),
    ].flatMap((list) => list ?? []);
    const hit = bindings.find((binding) => claimed.has(String(binding.HostPort)));
    if (hit) return { name: item.Name.replace(/^\//, ''), port: Number(hit.HostPort) };
  }
  return undefined;
}

export function validateRetainedContainer(item, expected, image, target) {
  const same = (actual, wanted, field) =>
    assert.deepEqual(actual, wanted, `retained container ${field} drift`);
  same(item.Config.Image, expected.image, 'image reference');
  same(item.Image, image.Id, 'actual image content');
  same(
    item.Config.Env && envMap(item.Config.Env),
    { ...envMap(image.Config.Env), ...expected.environment },
    'environment/data path',
  );
  same(item.Config.Cmd, expected.command ?? image.Config.Cmd, 'command');
  same(item.Config.Entrypoint, expected.entrypoint ?? image.Config.Entrypoint, 'entrypoint');
  same(item.Config.User, expected.user ?? image.Config.User ?? '', 'user');
  same(
    item.Config.WorkingDir,
    expected.working_dir ?? image.Config.WorkingDir ?? '',
    'working directory',
  );
  same(item.HostConfig.PidsLimit, 128, 'PID cap');
  same(item.HostConfig.NanoCpus, 1000000000, 'CPU cap');
  // `compose config --format json` renders mem_limit as a string; Docker reports a number.
  same(item.HostConfig.Memory, Number(expected.mem_limit), 'memory cap');
  same(item.HostConfig.Privileged, false, 'privileged');
  same(item.HostConfig.ReadonlyRootfs, false, 'root filesystem policy');
  same(item.HostConfig.NetworkMode, `${target.project}_default`, 'network mode');
  same(
    Object.keys(item.NetworkSettings.Networks),
    [`${target.project}_default`],
    'attached networks',
  );
  for (const key of [
    'CapAdd',
    'CapDrop',
    'SecurityOpt',
    'Devices',
    'DeviceRequests',
    'ExtraHosts',
    'Dns',
    'DnsSearch',
    'GroupAdd',
    'VolumesFrom',
  ])
    same(item.HostConfig[key] ?? [], [], key);
  same(item.HostConfig.PidMode ?? '', '', 'PID namespace');
  same(item.HostConfig.IpcMode, 'private', 'IPC namespace');
  same(Object.keys(item.HostConfig.Tmpfs ?? {}), [], 'tmpfs mounts');
  same(Object.keys(item.HostConfig.PortBindings).length, expected.ports.length, 'port count');
  for (const port of expected.ports) {
    same(
      item.HostConfig.PortBindings[`${port.target}/${port.protocol}`],
      [{ HostIp: '127.0.0.1', HostPort: String(port.published) }],
      'port binding',
    );
  }
  // Complete mount equality prevents expected own PGDATA plus a redirected foreign mount.
  same(item.Mounts.length, expected.volumes.length, 'mount count');
  for (const mount of expected.volumes) {
    const actual = item.Mounts.find((m) => m.Destination === mount.target);
    assert.ok(actual, 'retained container missing mount');
    same(actual.Type, mount.type, 'mount type');
    same(actual.RW, !mount.read_only, 'mount access');
    if (mount.type === 'volume')
      same(actual.Name, `${target.project}_${mount.source}`, 'owned persistent volume');
    else if (mount.type === 'bind')
      same(hostPath(actual.Source), hostPath(mount.source), 'bind source');
    else throw new Error('unapproved persistent mount type');
  }
}

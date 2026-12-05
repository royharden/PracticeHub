import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { locateDemo, readHost, requestStop, sameDatabaseSources } from './demo-host.mjs';

const node = process.execPath;
const settings = { owner: 'Demo-Owner', subnet: '10.245.90.0/28', portsScript: node };
const tools = { python: node, docker: node, compose: node, pnpm: node };

test('host settings: required keys, tool paths and one demo instance per checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ph-demo-host-'));
  try {
    const file = join(dir, 'practicehub.local.json');
    assert.throws(() => readHost(file, {}), /host settings file not found/);
    writeFileSync(file, JSON.stringify({ ...settings, ...tools, subnet: undefined }));
    assert.throws(() => readHost(file, {}), /"subnet" is required/);
    writeFileSync(file, JSON.stringify(settings));
    assert.throws(() => readHost(file, { PATH: dir }), /"docker" was not found/);
    writeFileSync(file, JSON.stringify({ ...settings, ...tools }));
    assert.deepEqual(readHost(file, {}).tools, { ...tools, portsScript: node });

    const env = { PH_DEMO_HOST: file, LOCALAPPDATA: dir };
    const first = locateDemo(join(dir, 'CheckoutA'), [], env);
    assert.match(first.instance, /^demo-[0-9a-f]{10}$/);
    assert.equal(first.runtimeDir, join(dir, 'PracticeHub', first.instance));
    assert.equal(locateDemo(join(dir, 'checkouta'), [], env).instance, first.instance);
    assert.notEqual(locateDemo(join(dir, 'CheckoutB'), [], env).instance, first.instance);
    writeFileSync(file, JSON.stringify({ ...settings, ...tools, instance: 'pair1' }));
    assert.equal(locateDemo(dir, ['--host', file], {}).instance, 'pair1');
    assert.throws(() => locateDemo(dir, ['--fresh'], env), /only option is --host/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a resume compares only the migrations and seeds the database was built from', () => {
  const saved = { 'package.json': 'a', 'modules/x/migrations/0001.sql': 'm1' };
  assert.equal(sameDatabaseSources(saved, { ...saved, 'package.json': 'b' }), true);
  assert.equal(
    sameDatabaseSources(saved, { ...saved, 'modules/x/migrations/0001.sql': 'm2' }),
    false,
  );
  assert.equal(sameDatabaseSources(saved, { ...saved, 'infra/postgres/seed/9.sql': 's' }), false);
});

test('demo:stop reaches the launcher through the keeper and gets its exit status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ph-demo-keeper-'));
  const pipe =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\practicehub-test-${process.pid}`
      : join(dir, 'demo.sock');
  try {
    assert.equal(await requestStop(pipe), null);
    // Stands in for the launcher: exits 0 when it reads the foreground `stop` line.
    const launcher = join(dir, 'launcher.mjs');
    writeFileSync(
      launcher,
      "process.stdin.on('data', (line) => String(line).trim() === 'stop' && process.exit(0));\n",
    );
    const keeper = spawn(node, ['tools/scripts/demo-keeper.mjs', pipe, launcher], {
      stdio: 'ignore',
    });
    const closed = new Promise((resolveClosed) => keeper.once('close', resolveClosed));
    while ((await requestStop(pipe, { probeOnly: true })) === null) await sleep(50);
    assert.equal(await requestStop(pipe), 'closed 0');
    assert.equal(await closed, 0);
    assert.equal(await requestStop(pipe), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

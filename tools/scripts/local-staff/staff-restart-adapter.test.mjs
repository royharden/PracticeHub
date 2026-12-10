/* global AbortController */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import process from 'node:process';
import { setImmediate, setTimeout, clearTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { createStaffRestartAdapter } from './staff-restart-adapter.mjs';

const config = () => ({ marker: 'fabricated-staff-sentinel', port: 23456 });
const banner = 'Staff workspace: http://127.0.0.1:23456/  (synthetic data, Ctrl+C to stop)\n';
const base = () => ({
  config: config(),
  executable: process.execPath,
  entry: fileURLToPath(new URL('./staff-restart-adapter.fixture.mjs', import.meta.url)),
  cwd: process.cwd(),
  env: {},
  expectedPort: 23456,
  readinessMs: 30,
  closeMs: 20,
});
function fakeOwner(behavior = {}) {
  const calls = [];
  const owner = {
    kind: 'finite-process-tree-owner',
    deadlineMs: 1000,
    launch(spec, events) {
      if (behavior.startFail) throw new Error('fabricated-private-detail');
      const row = { spec, events, payload: null, stops: 0 };
      calls.push(row);
      return {
        endStdin(payload) {
          row.payload = payload;
          if (behavior.stdinFail) return Promise.reject(new Error('fabricated-private-detail'));
          setImmediate(() => {
            if (behavior.earlyClose) {
              events.rootClose();
              events.treeClose({ complete: true, descendants: 0, code: 0 });
            } else if (behavior.stderr) events.stderr(Buffer.from(banner));
            else if (behavior.silent) {
              /* bounded readiness must expire */
            } else {
              const text = behavior.text ?? banner;
              for (const byte of Buffer.from(text)) events.stdout(Buffer.from([byte]));
            }
          });
          return Promise.resolve();
        },
        requestStop() {
          row.stops++;
          if (behavior.stopRefused) return false;
          if (behavior.stopThrow) throw new Error('fabricated-private-detail');
          setImmediate(() => {
            events.rootClose();
            if (!behavior.rootOnly)
              events.treeClose({
                complete: !behavior.unknownTree,
                descendants: behavior.unknownTree ? null : 0,
                code: 0,
              });
          });
          return true;
        },
      };
    },
  };
  return { owner, calls };
}

test('exact chunked stdout protocol, captured payload and env unchanged across generations', async () => {
  const f = fakeOwner();
  const input = base();
  const a = createStaffRestartAdapter({ ...input, owner: f.owner });
  input.config.marker = 'changed-after-capture';
  input.env.EXTRA = 'must-not-transfer';
  const state = await a.restart();
  assert.equal(state.stage, 'generation2-ready');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].payload, JSON.stringify(config()));
  assert.equal(f.calls[1].payload, f.calls[0].payload);
  assert.deepEqual(f.calls[1].spec.env, {});
  assert.equal(JSON.stringify(state).includes('fabricated-staff-sentinel'), false);
  assert.equal(JSON.stringify(f.calls[0].spec).includes('fabricated-staff-sentinel'), false);
  assert.equal(
    (await a.stop(state.owned[1].token)).owned.every((r) => r.closed),
    true,
  );
});

test('explicit initial start leaves the staff app available until the restart trigger', async () => {
  const f = fakeOwner({ rootOnly: true });
  const input = base();
  const a = createStaffRestartAdapter({
    ...input,
    owner: f.owner,
    closeMs: 2000,
  });
  const first = await a.start();
  assert.equal(first.stage, 'generation1-ready');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].stops, 0);
  const captured = f.calls[0].payload;
  input.config.marker = 'changed-during-staff-journey';
  const pending = a.restart();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls[0].stops, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(a.snapshot().owned[0].closed, false);
  f.calls[0].events.treeClose({ complete: true, descendants: 0, code: 0 });
  const second = await pending;
  assert.equal(second.stage, 'generation2-ready');
  assert.equal(second.owned.length, 2);
  assert.equal(f.calls[1].payload, captured);
  assert.equal(second.owned[0].token, first.owned[0].token);
  assert.notEqual(second.owned[1].token, first.owned[0].token);
  const stopping = a.stop(second.owned[1].token);
  f.calls[1].events.treeClose({ complete: true, descendants: 0, code: 0 });
  assert.ok((await stopping).owned.every((row) => row.closed));
});

test('guarded replacement requires release for the closed generation and its listener', async () => {
  const f = fakeOwner({ rootOnly: true });
  const launch = f.owner.launch;
  const handles = [];
  f.owner.launch = (...args) => {
    const handle = launch(...args);
    handles.push(handle);
    return handle;
  };
  let observed;
  const requested = new Promise((resolve) => {
    observed = resolve;
  });
  let release;
  f.owner.observeListenerRelease = (handle, port) => {
    observed({ handle, port });
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const a = createStaffRestartAdapter({
    ...base(),
    owner: f.owner,
    shutdownSignal: new AbortController().signal,
    closeMs: 1000,
  });
  await a.start();
  const pending = a.restart();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(release, undefined);
  f.calls[0].events.treeClose({ complete: true, descendants: 0, code: 0 });
  assert.deepEqual(await requested, { handle: handles[0], port: 23456 });
  assert.equal(f.calls.length, 1);
  assert.equal(a.snapshot().owned[0].closed, true);
  assert.equal(a.snapshot().owned[0].listenerReleased, null);
  release({ released: true, port: 23456 });
  const second = await pending;
  assert.equal(second.stage, 'generation2-ready');
  assert.equal(second.owned[0].listenerReleased, true);
  const stopped = a.stop(second.owned[1].token);
  f.calls[1].events.treeClose({ complete: true, descendants: 0, code: 0 });
  await stopped;
});

test('unconfirmed listener observations prevent replacement even after tree closure', async () => {
  for (const observation of [
    () => ({ released: false, port: 23456 }),
    () => ({ released: true, port: 23457 }),
    () => undefined,
    () => false, // The launcher's listening() preflight collapses connection errors.
    ...['EACCES', 'ECONNREFUSED'].map(
      (code) => () => Promise.reject(Object.assign(new Error(), { code })),
    ),
    () => Promise.reject(new Error('observer unavailable')),
    () => new Promise(() => {}),
  ]) {
    const f = fakeOwner();
    f.owner.observeListenerRelease = observation;
    const a = createStaffRestartAdapter({
      ...base(),
      owner: f.owner,
      shutdownSignal: new AbortController().signal,
    });
    const state = await a.restart();
    assert.equal(state.incomplete, 'generation1-listener-release-unconfirmed');
    assert.equal(state.owned[0].closed, true);
    assert.equal(state.owned[0].listenerReleased, null);
    assert.equal(f.calls.length, 1);
  }
});

test('shutdown during release or deferred admission prevents physical replacement', async (t) => {
  // Exercise the two shutdown boundaries without advancing the supervisor's deadline clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  for (const deferred of [false, true]) {
    const shutdown = new AbortController();
    const f = fakeOwner();
    f.owner.observeListenerRelease = async (_handle, port) => {
      if (deferred) {
        setImmediate(() => shutdown.abort());
      } else {
        await new Promise((resolve) =>
          setImmediate(() => {
            shutdown.abort();
            resolve();
          }),
        );
      }
      return { released: true, port };
    };
    const a = createStaffRestartAdapter({
      ...base(),
      owner: f.owner,
      shutdownSignal: shutdown.signal,
    });
    const state = await a.restart();
    assert.equal(state.incomplete, 'shutdown-requested');
    assert.equal(f.calls.length, 1);
    assert.deepEqual(
      state.owned.map((row) => row.generation),
      [1],
    );
    const drained = await a.stop(state.owned[0].token);
    assert.equal(drained.owned[0].closed, true);
    assert.equal(drained.owned[0].listenerReleased, true);
    assert.equal(f.calls[0].stops, 1);
  }
});

test('an owner launch that throws after replacement admission retains unknown custody', async () => {
  const f = fakeOwner();
  const launch = f.owner.launch;
  let attempts = 0;
  f.owner.launch = (...args) => {
    if (++attempts === 2) throw new Error('owner admission outcome unknown');
    return launch(...args);
  };
  f.owner.observeListenerRelease = (_handle, port) => ({ port, released: true });
  const a = createStaffRestartAdapter({
    ...base(),
    owner: f.owner,
    shutdownSignal: new AbortController().signal,
  });
  const state = await a.restart();
  assert.equal(attempts, 2);
  assert.equal(state.owned.length, 2);
  assert.equal(state.owned[1].failed, true);
  const drained = await a.stop(state.owned[1].token);
  assert.equal(drained.owned[1].closed, false);
  assert.equal(drained.stage, 'incomplete');
});

test('guarded construction requires an owner observer before first launch', () => {
  const f = fakeOwner();
  assert.throws(
    () =>
      createStaffRestartAdapter({
        ...base(),
        owner: f.owner,
        shutdownSignal: new AbortController().signal,
      }),
    /finite tree owner/,
  );
  f.owner.observeListenerRelease = () => true;
  assert.throws(
    () => createStaffRestartAdapter({ ...base(), owner: f.owner }),
    /finite tree owner/,
  );
  assert.equal(f.calls.length, 0);
});

test('missing or nonfinite tree owner fails closed, no raw spawn fallback', () => {
  for (const owner of [
    undefined,
    {},
    {
      kind: 'finite-process-tree-owner',
      deadlineMs: Infinity,
      launch() {
        throw new Error('unused');
      },
    },
  ])
    assert.throws(() => createStaffRestartAdapter({ ...base(), owner }), /finite tree owner/);
});

test('wrong port, lookalike, stderr, extra output and overflow cannot establish readiness', async () => {
  for (const behavior of [
    { text: banner.replace('23456', '23457') },
    { text: `prefix${banner}` },
    { stderr: true },
    { text: `${banner}unexpected\n` },
    { text: 'x'.repeat(5000) },
  ]) {
    const f = fakeOwner(behavior);
    const a = createStaffRestartAdapter({ ...base(), owner: f.owner });
    const state = await a.restart();
    assert.equal(state.stage, 'incomplete');
    assert.equal(f.calls.length, 1);
    assert.equal(JSON.stringify(state).includes('Staff workspace'), false);
    await a.stop(state.owned[0].token);
  }
});

test('stdin/start/early close/readiness timeout remain explicit incomplete', async () => {
  for (const behavior of [
    { stdinFail: true },
    { startFail: true },
    { earlyClose: true },
    { silent: true },
  ]) {
    const f = fakeOwner(behavior);
    const a = createStaffRestartAdapter({ ...base(), owner: f.owner });
    const state = await a.restart();
    assert.equal(state.stage, 'incomplete');
    assert.ok(f.calls.length <= 1);
    assert.equal(JSON.stringify(state).includes('fabricated-private-detail'), false);
    await a.stop(state.owned[0].token);
  }
});

test('unknown descendants, root-only close and stop refusal prevent second generation', async () => {
  for (const behavior of [
    { unknownTree: true },
    { rootOnly: true },
    { stopRefused: true },
    { stopThrow: true },
  ]) {
    const f = fakeOwner(behavior);
    const a = createStaffRestartAdapter({ ...base(), owner: f.owner });
    const state = await a.restart();
    assert.equal(state.stage, 'incomplete');
    assert.equal(f.calls.length, 1);
    assert.equal(state.owned[0].closed, false);
    assert.equal(f.calls[0].stops, 1);
    await a.stop(state.owned[0].token);
    assert.equal(f.calls[0].stops, 1);
  }
});

test('banner never beats acknowledged stdin delivery or observed whole-tree close', async () => {
  const f = fakeOwner();
  let completeStdin;
  const launch = f.owner.launch;
  f.owner.launch = (spec, events) => {
    const h = launch(spec, events);
    h.endStdin = (payload) => {
      f.calls.at(-1).payload = payload;
      events.stdout(Buffer.from(banner));
      return new Promise((r) => {
        completeStdin = r;
      });
    };
    return h;
  };
  const a = createStaffRestartAdapter({
    ...base(),
    owner: f.owner,
    readinessMs: 200,
  });
  const pending = a.restart();
  while (!completeStdin) await new Promise((r) => setImmediate(r));
  assert.equal(a.snapshot().owned[0].ready, false);
  completeStdin();
  while (f.calls.length < 2) await new Promise((r) => setImmediate(r));
  completeStdin();
  const state = await pending;
  assert.equal(state.stage, 'generation2-ready');
  await a.stop(state.owned[1].token);
});

test('serialization errors redact source detail and accept no shell/PID/config file interface', () => {
  const f = fakeOwner();
  assert.throws(
    () =>
      createStaffRestartAdapter({
        ...base(),
        owner: f.owner,
        config: {
          toJSON() {
            throw new Error('fabricated-private-detail');
          },
        },
      }),
    (e) => e.message === 'Staff payload serialization failed',
  );
  assert.throws(() => createStaffRestartAdapter({ ...base(), owner: f.owner, entry: 'relative' }));
  assert.equal(f.calls.length, 0);
});

test('post-ready stdout stderr and unknown-tree failures publicly stay incomplete', async () => {
  for (const late of [
    (events) => events.stdout(Buffer.from('unexpected-after-readiness\n')),
    (events) => events.stderr(Buffer.from('fabricated-private-detail')),
    (events) => events.treeClose({ complete: false, descendants: null }),
  ]) {
    const f = fakeOwner();
    const a = createStaffRestartAdapter({ ...base(), owner: f.owner });
    assert.equal((await a.restart()).stage, 'generation2-ready');
    late(f.calls[1].events);
    const observed = a.snapshot();
    const stopped = await a.stop(observed.owned[1].token);
    assert.equal(observed.stage, 'incomplete');
    assert.ok(observed.incomplete);
    assert.equal(observed.owned[1].failed, true);
    assert.equal(observed.owned[1].closed, false);
    assert.equal(stopped.stage, 'incomplete');
    assert.ok(stopped.incomplete);
    assert.equal(stopped.owned[1].closed, true);
    assert.equal(JSON.stringify(stopped).includes('fabricated-private-detail'), false);
    await assert.rejects(a.restart(), /already attempted/);
    assert.equal(f.calls.length, 2);
  }
});

test(
  'inert stdin/stdout two-generation composition: test owner only, not OS tree qualification',
  // Limits sized for a busy machine, where starting one Node process has taken over 4 seconds.
  { timeout: 90000 },
  async (t) => {
    const observations = [];
    const owner = {
      kind: 'finite-process-tree-owner',
      deadlineMs: 30000,
      launch(spec, events) {
        const child = spawn(spec.executable, [spec.entry], {
          cwd: spec.cwd,
          env: spec.env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const row = {
          pid: child.pid,
          spawnRequestedUtc: new Date().toISOString(),
          closeUtc: null,
        };
        observations.push(row);
        if (process.env.PH_STAFF_ADAPTER_PID_RECEIPT)
          appendFileSync(
            process.env.PH_STAFF_ADAPTER_PID_RECEIPT,
            `${child.pid},${process.pid},${row.spawnRequestedUtc}\n`,
          );
        const deadline = setTimeout(() => child.kill(), spec.deadlineMs);
        child.stdout.on('data', events.stdout);
        child.stderr.on('data', events.stderr);
        child.on('error', events.error);
        child.stdin.on('error', events.error);
        child.on('close', (code, signal) => {
          clearTimeout(deadline);
          row.closeUtc = new Date().toISOString();
          row.code = code;
          row.signal = signal;
          events.rootClose();
          // This inert fixture's reviewed code spawns no children. No real Job proof inferred.
          events.treeClose({ complete: true, descendants: 0, code, signal });
        });
        return {
          async endStdin(payload) {
            await new Promise((resolve, reject) => {
              child.stdin.once('error', reject);
              child.stdin.end(payload, resolve);
            });
            // Only the external PID collector needs an observation window.
            if (process.env.PH_STAFF_ADAPTER_PID_RECEIPT)
              await new Promise((resolve) => setTimeout(resolve, 2000));
          },
          requestStop: () => child.kill(),
        };
      },
    };
    const a = createStaffRestartAdapter({
      ...base(),
      env: { SystemRoot: process.env.SystemRoot ?? '' },
      owner,
      readinessMs: 20000,
      closeMs: 5000,
    });
    t.after(async () => {
      for (const r of a.snapshot().owned) await a.stop(r.token);
    });
    const state = await a.restart();
    assert.equal(
      state.stage,
      'generation2-ready',
      JSON.stringify({
        stage: state.stage,
        incomplete: state.incomplete,
        owned: state.owned.map(({ generation, ready, closed, failed, stopRequested }) => ({
          generation,
          ready,
          closed,
          failed,
          stopRequested,
        })),
      }),
    );
    assert.equal(observations.length, 2);
    assert.notEqual(observations[0].pid, observations[1].pid);
    assert.ok(observations[0].closeUtc <= observations[1].spawnRequestedUtc);
    const final = await a.stop(state.owned[1].token);
    assert.equal(final.owned.filter((r) => !r.closed).length, 0);
    assert.ok(observations.every((r) => r.closeUtc));
    t.diagnostic(
      JSON.stringify({
        fixtureProcesses: observations,
        finalOwnedDescendants: 0,
        treeEnforcement: 'inert-test-owner-only',
      }),
    );
  },
);

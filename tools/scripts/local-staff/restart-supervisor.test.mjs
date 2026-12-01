import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { appendFileSync } from 'node:fs';
import { setTimeout, setImmediate } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { createRestartSupervisor } from './restart-supervisor.mjs';

function fakeFactory({ ready = true, close = true, kill = true } = {}) {
  const children = [];
  return {
    children,
    spawnChild() {
      const child = new EventEmitter();
      child.kills = 0;
      child.kill = () => {
        child.kills++;
        if (close) setImmediate(() => child.emit('close', 0, null));
        return kill;
      };
      children.push(child);
      if (ready) setImmediate(() => child.emit('message', { type: 'ready' }));
      return child;
    },
  };
}
const launchFake = ({ launch }) => launch('inert', []);

test('second generation waits for observed close, same closure and no input mutation', async () => {
  const f = fakeFactory({ close: false });
  const input = Object.freeze({ marker: 'synthetic-opaque' });
  const sequence = [];
  const s = createRestartSupervisor({
    spawnChild: f.spawnChild,
    closeMs: 200,
    start({ launch, generation }) {
      sequence.push([generation, input]);
      return launch('inert', []);
    },
  });
  const pending = s.restart();
  while (!f.children[0]?.kills) await new Promise((r) => setImmediate(r));
  f.children[0].emit('disconnect');
  f.children[0].emit('exit', 0);
  await new Promise((r) => setImmediate(r));
  assert.equal(f.children.length, 1);
  assert.equal(s.snapshot().owned[0].closed, false);
  f.children[0].emit('close', 0, null);
  const result = await pending;
  assert.equal(result.stage, 'generation2-ready');
  assert.deepEqual(sequence, [
    [1, input],
    [2, input],
  ]);
  const stop = s.stop(result.owned[1].token);
  f.children[1].emit('close', 0, null);
  assert.equal(
    (await stop).owned.every((r) => r.closed),
    true,
  );
  await assert.rejects(s.restart(), /already attempted/);
});

test('initial start excludes overlapping launches and a stopped first generation cannot restart', async () => {
  const f = fakeFactory();
  const s = createRestartSupervisor({ start: launchFake, spawnChild: f.spawnChild });
  const pending = s.start();
  await assert.rejects(s.start(), /already attempted/);
  await assert.rejects(s.restart(), /unavailable/);
  const first = await pending;
  await assert.rejects(s.start(), /already attempted/);
  assert.equal(first.stage, 'generation1-ready');
  await s.stop(first.owned[0].token);
  await assert.rejects(s.restart(), /unavailable/);
  assert.equal(f.children.length, 1);
});

test('unowned tokens and borrowed transport are refused without foreign kill', async () => {
  const f = fakeFactory();
  const s = createRestartSupervisor({ start: () => ({ pid: 123 }), spawnChild: f.spawnChild });
  assert.equal((await s.restart()).stage, 'incomplete');
  await assert.rejects(s.stop({ pid: 123 }), /Unowned/);
  assert.equal(f.children.length, 0);
  const g = fakeFactory();
  const same = g.spawnChild();
  const reused = createRestartSupervisor({ start: launchFake, spawnChild: () => same });
  const state = await reused.restart();
  assert.equal(state.incomplete, 'generation2-start-failed');
  assert.equal(same.kills, 1);
});

test('start throw and readiness timeout retain incomplete owned facts', async () => {
  const f = fakeFactory({ ready: false });
  const s = createRestartSupervisor({
    spawnChild: f.spawnChild,
    start({ launch }) {
      launch('inert', []);
      throw new Error('private input must not escape');
    },
  });
  const a = await s.restart();
  assert.equal(a.incomplete, 'generation1-start-failed');
  assert.equal(a.owned.length, 1);
  assert.equal(JSON.stringify(a).includes('private input'), false);
  await s.stop(a.owned[0].token);
  const t = createRestartSupervisor({
    start: launchFake,
    spawnChild: f.spawnChild,
    readinessMs: 10,
  });
  const b = await t.restart();
  assert.equal(b.incomplete, 'generation1-readiness-incomplete');
  assert.equal(b.owned[0].closed, false);
  await t.stop(b.owned[0].token);
});

test('close timeout and refused kill never start generation2 or claim closed', async () => {
  for (const kill of [true, false]) {
    const f = fakeFactory({ close: false, kill });
    const s = createRestartSupervisor({ start: launchFake, spawnChild: f.spawnChild, closeMs: 10 });
    const state = await s.restart();
    assert.equal(state.stage, 'incomplete');
    assert.equal(state.owned[0].closed, false);
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].kills, 1);
    await s.stop(state.owned[0].token);
    assert.equal(f.children[0].kills, 1);
    f.children[0].emit('close', 0, null);
  }
});

test('late start timeout cannot issue another launch; no duplicate starts', async () => {
  const f = fakeFactory();
  let lateLaunch;
  const s = createRestartSupervisor({
    spawnChild: f.spawnChild,
    readinessMs: 10,
    start({ launch }) {
      lateLaunch = launch;
      return new Promise(() => {});
    },
  });
  assert.equal((await s.restart()).stage, 'incomplete');
  assert.throws(() => lateLaunch('inert', []), /refused/);
  assert.equal(f.children.length, 0);
});

test('transport error and duplicate launch stay incomplete without leaking callback error', async () => {
  const f = fakeFactory({ ready: false });
  const s = createRestartSupervisor({
    spawnChild: f.spawnChild,
    start({ launch }) {
      const token = launch('inert', []);
      setImmediate(() => f.children[0].emit('error', new Error('opaque')));
      return token;
    },
  });
  const state = await s.restart();
  assert.equal(state.stage, 'incomplete');
  await s.stop(state.owned[0].token);
  const d = createRestartSupervisor({
    spawnChild: f.spawnChild,
    start({ launch }) {
      launch('inert', []);
      return launch('inert', []);
    },
  });
  const duplicate = await d.restart();
  assert.equal(duplicate.owned.length, 1);
  assert.equal(duplicate.stage, 'incomplete');
  await d.stop(duplicate.owned[0].token);
});

test(
  'real inert children: two generations close, zero owned descendants, no setup',
  { timeout: 10000 },
  async (t) => {
    const evidence = [];
    const children = [];
    const s = createRestartSupervisor({
      readinessMs: 4000,
      closeMs: 1000,
      spawnChild(file, args, options) {
        const child = spawn(file, args, options);
        children.push(child);
        if (process.env.PH_RESTART_TEST_PID_RECEIPT)
          appendFileSync(process.env.PH_RESTART_TEST_PID_RECEIPT, `${child.pid},${process.pid}\n`);
        const row = {
          pid: child.pid,
          generation: children.length,
          spawnRequestedUtc: new Date().toISOString(),
          closeUtc: null,
        };
        child.once('spawn', () => {
          row.spawnObservedUtc = new Date().toISOString();
        });
        child.once('close', (code, signal) => {
          row.closeUtc = new Date().toISOString();
          row.exitCode = code;
          row.signal = signal;
        });
        evidence.push(row);
        return child;
      },
      async start({ launch }) {
        const token = launch(
          process.execPath,
          [fileURLToPath(new URL('./restart-supervisor.fixture.mjs', import.meta.url))],
          {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            env: { SystemRoot: process.env.SystemRoot ?? '' },
          },
        );
        // Gives the external evidence collector time to query only this exact owned PID.
        if (process.env.PH_RESTART_TEST_PID_RECEIPT)
          await new Promise((resolve) => setTimeout(resolve, 2000));
        return token;
      },
    });
    t.after(async () => {
      for (const row of s.snapshot().owned) await s.stop(row.token);
    });
    const state = await s.restart();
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
    assert.equal(evidence.length, 2);
    assert.notEqual(evidence[0].pid, evidence[1].pid);
    assert.ok(evidence[0].closeUtc <= evidence[1].spawnRequestedUtc);
    const final = await s.stop(state.owned[1].token);
    assert.equal(final.owned.filter((r) => !r.closed).length, 0);
    assert.ok(evidence.every((r) => r.spawnObservedUtc && r.closeUtc));
    t.diagnostic(JSON.stringify({ fixtureEvidence: evidence, finalOwnedDescendants: 0 }));
  },
);

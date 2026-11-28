import { spawn } from 'node:child_process';
import { setTimeout, clearTimeout } from 'node:timers';

/** Offline control primitive, not a staff launcher.
 * start({ launch, generation }) retains application configuration in its caller closure.
 * Return the opaque token from launch(file, argv, options); launch creates custody.
 * The trusted spawnChild transport is injectable for deterministic tests, never PID claims.
 * INT owns reconciliation with launcher config retention/readiness and live authority.
 * No setup/reseed hook, filesystem, logging, process discovery or PID-based stop exists.
 */
export function createRestartSupervisor({
  start,
  spawnChild = spawn,
  readinessMs = 1000,
  closeMs = 1000,
}) {
  if (
    typeof start !== 'function' ||
    typeof spawnChild !== 'function' ||
    ![readinessMs, closeMs].every((n) => Number.isInteger(n) && n > 0 && n <= 30000)
  )
    throw new TypeError('Invalid supervisor contract');
  const records = new Map();
  const transports = new WeakSet();
  let stage = 'idle';
  let incomplete = null;
  let used = false;

  const snapshot = () =>
    Object.freeze({
      stage,
      incomplete,
      owned: Object.freeze(
        [...records.values()].map((r) =>
          Object.freeze({
            token: r.token,
            generation: r.generation,
            ready: r.ready,
            closed: r.closed,
            stopRequested: r.stopRequested,
            failed: r.failed,
            exitCode: r.exitCode,
            signal: r.signal,
          }),
        ),
      ),
    });
  function fail(reason) {
    incomplete ??= reason;
    stage = 'incomplete';
    return snapshot();
  }
  function bounded(promise, ms) {
    let timer;
    return Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }
  async function begin(generation) {
    stage = `generation${generation}-start`;
    let accepting = true;
    let issued;
    const launch = (file, args, options = {}) => {
      if (!accepting || issued || options.shell || options.detached)
        throw new Error('Launch refused');
      const child = spawnChild(file, args, { ...options, shell: false, detached: false });
      if (
        !child ||
        transports.has(child) ||
        typeof child.on !== 'function' ||
        typeof child.kill !== 'function'
      )
        throw new Error('Invalid owned transport');
      transports.add(child);
      const token = Object.freeze({});
      let wakeReady;
      let wakeClose;
      const r = {
        token,
        child,
        generation,
        ready: false,
        closed: false,
        stopRequested: false,
        failed: false,
        exitCode: null,
        signal: null,
        readiness: new Promise((resolve) => (wakeReady = resolve)),
        closure: new Promise((resolve) => (wakeClose = resolve)),
      };
      records.set(token, r);
      issued = token;
      child.on('message', (message) => {
        if (message?.type === 'ready' && !r.closed && !r.failed) {
          r.ready = true;
          wakeReady(true);
        }
      });
      child.on('error', () => {
        r.failed = true;
        wakeReady(false);
      });
      child.on('close', (code, signal) => {
        r.closed = true;
        r.exitCode = code;
        r.signal = signal;
        wakeReady(false);
        wakeClose(true);
      });
      // Disconnect and exit alone intentionally establish neither readiness nor close.
      return token;
    };
    let result;
    try {
      result = await bounded(
        Promise.resolve().then(() => start(Object.freeze({ launch, generation }))),
        readinessMs,
      );
    } catch {
      accepting = false;
      fail(`generation${generation}-start-failed`);
      return null;
    }
    accepting = false;
    if (!issued || result !== issued) {
      fail(`generation${generation}-start-incomplete`);
      return null;
    }
    const r = records.get(issued);
    stage = `generation${generation}-readiness`;
    if (!(await bounded(r.readiness, readinessMs)) || r.closed || r.failed) {
      fail(`generation${generation}-readiness-incomplete`);
      return null;
    }
    return r;
  }
  async function stop(token) {
    const r = records.get(token);
    if (!r) throw new Error('Unowned handle refused');
    if (!r.closed && !r.stopRequested) {
      r.stopRequested = true;
      try {
        if (!r.child.kill()) return fail(`generation${r.generation}-stop-refused`);
      } catch {
        return fail(`generation${r.generation}-stop-failed`);
      }
    }
    if (!(await bounded(r.closure, closeMs)) || r.failed)
      return fail(`generation${r.generation}-close-incomplete`);
    if (!incomplete) stage = `generation${r.generation}-closed`;
    return snapshot();
  }
  return Object.freeze({
    snapshot,
    stop,
    async restart() {
      if (used) throw new Error('Restart already attempted');
      used = true;
      const first = await begin(1);
      if (!first) return snapshot();
      await stop(first.token);
      if (incomplete) return snapshot();
      const second = await begin(2);
      if (second) stage = 'generation2-ready';
      return snapshot();
    },
  });
}

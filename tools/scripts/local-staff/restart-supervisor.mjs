/* global AbortSignal */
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
  admitChild,
  shutdownSignal,
  observeListenerRelease,
  readinessMs = 1000,
  closeMs = 1000,
}) {
  if (
    ((shutdownSignal !== undefined || observeListenerRelease !== undefined) &&
      (!(shutdownSignal instanceof AbortSignal) || typeof observeListenerRelease !== 'function')) ||
    typeof start !== 'function' ||
    typeof spawnChild !== 'function' ||
    (admitChild !== undefined && typeof admitChild !== 'function') ||
    ![readinessMs, closeMs].every((n) => Number.isInteger(n) && n > 0 && n <= 30000)
  )
    throw new TypeError('Invalid supervisor contract');
  const records = new Map();
  const transports = new WeakSet();
  let stage = 'idle';
  let incomplete = null;
  let used = false;
  let firstGeneration;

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
            ...(observeListenerRelease && {
              listenerReleased: r.listenerReleased ?? null,
            }),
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
      if (shutdownSignal?.aborted || !accepting || issued || options.shell || options.detached)
        throw new Error('Launch refused');
      const child = spawnChild(file, args, {
        ...options,
        shell: false,
        detached: false,
      });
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
      admitChild?.(child);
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
      fail(
        shutdownSignal?.aborted && !issued
          ? 'shutdown-requested'
          : `generation${generation}-start-failed`,
      );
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
    async start() {
      if (stage !== 'idle' || used) throw new Error('Initial start already attempted');
      firstGeneration = await begin(1);
      if (firstGeneration) stage = 'generation1-ready';
      return snapshot();
    },
    async restart() {
      if (used) throw new Error('Restart already attempted');
      if (stage !== 'idle' && stage !== 'generation1-ready')
        throw new Error('Initial generation unavailable for restart');
      used = true;
      const first = firstGeneration ?? (await begin(1));
      if (!first) return snapshot();
      if (first.failed || first.closed || first.stopRequested)
        return fail('generation1-unavailable');
      await stop(first.token);
      if (incomplete) return snapshot();
      if (shutdownSignal?.aborted) return fail('shutdown-requested');
      if (observeListenerRelease) {
        stage = 'generation1-listener-release';
        try {
          const receipt = await bounded(
            Promise.resolve().then(() => observeListenerRelease(first.child)),
            closeMs,
          );
          if (receipt !== true) return fail('generation1-listener-release-unconfirmed');
          first.listenerReleased = true;
        } catch {
          return fail('generation1-listener-release-unconfirmed');
        }
        if (shutdownSignal.aborted) return fail('shutdown-requested');
      }
      const second = await begin(2);
      if (second) stage = 'generation2-ready';
      return snapshot();
    },
  });
}

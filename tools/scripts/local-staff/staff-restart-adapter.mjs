/* global AbortSignal */
import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate } from 'node:timers';
import { isAbsolute } from 'node:path';
import { createRestartSupervisor } from './restart-supervisor.mjs';

/** INT owns future launcher/config-retention and real finite-tree-owner reconciliation.
 * owner is a TRUSTED capability, not authenticated by its structural tag:
 * {kind:'finite-process-tree-owner', deadlineMs, launch(spec, callbacks)}.
 * launch establishes ownership synchronously and returns {endStdin(payload),requestStop()}.
 * endStdin resolves only after successful delivery; requestStop returns a boolean.
 * callbacks: stdout(bytes), stderr(bytes), rootClose(), treeClose({complete,
 * descendants,code,signal}), error(). Only observed COMPLETE TREE close reaches supervisor.
 * Guarded owners implement observeListenerRelease(handle, port) and return {port, released}.
 * Supply the shared shutdown AbortSignal to every such adapter before starting the app.
 * Real Job/container enforcement is external; no raw-spawn fallback exists here.
 */
export function createStaffRestartAdapter({
  config,
  executable,
  entry,
  cwd,
  env,
  expectedPort,
  owner,
  shutdownSignal,
  readinessMs = 5000,
  closeMs = 5000,
  maxOutputBytes = 4096,
}) {
  if (
    ((shutdownSignal !== undefined || owner?.observeListenerRelease !== undefined) &&
      (!(shutdownSignal instanceof AbortSignal) ||
        typeof owner?.observeListenerRelease !== 'function')) ||
    owner?.kind !== 'finite-process-tree-owner' ||
    typeof owner.launch !== 'function' ||
    !Number.isInteger(owner.deadlineMs) ||
    owner.deadlineMs < 1 ||
    owner.deadlineMs > 30000 ||
    ![executable, entry, cwd].every((p) => typeof p === 'string' && isAbsolute(p)) ||
    !env ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    !Number.isInteger(expectedPort) ||
    expectedPort < 1 ||
    expectedPort > 65535 ||
    !Number.isInteger(maxOutputBytes) ||
    maxOutputBytes < 1 ||
    maxOutputBytes > 1048576
  )
    throw new TypeError('Explicit staff adapter and finite tree owner required');
  let payload;
  try {
    payload = JSON.stringify(config);
    if (typeof payload !== 'string' || Buffer.byteLength(payload) > 65536) throw new Error();
  } catch {
    throw new TypeError('Staff payload serialization failed');
  }
  // Capture once: mutations of caller config/env cannot change generation2's payload.
  const environment = Object.freeze({ ...env });
  const banner = `Staff workspace: http://127.0.0.1:${expectedPort}/  (synthetic data, Ctrl+C to stop)`;
  // The accepted supervisor records late transport errors on owned facts, but its
  // stage is a completed-operation snapshot. Keep adapter failure sticky for all
  // subsequent public reads/results, including after successful owned cleanup.
  let adapterIncomplete = null;
  const transport = () => {
    const bridge = new EventEmitter();
    let handle;
    let failed = false;
    let delivered = false;
    let bannerSeen = false;
    let ready = false;
    let closed = false;
    let bytes = 0;
    let pending = '';
    const decoder = new StringDecoder('utf8');
    const fail = () => {
      if (!failed) {
        failed = true;
        adapterIncomplete ??= 'staff-protocol-or-tree-incomplete';
        bridge.emit('error', new Error('Staff protocol or tree custody incomplete'));
      }
    };
    const acknowledge = () => {
      if (delivered && bannerSeen && !failed && !closed && !ready) {
        ready = true;
        bridge.emit('message', { type: 'ready' });
      }
    };
    // The observer is bound to this generation's actual owner handle and configured port.
    bridge.observeListenerRelease = async () => {
      const receipt = await owner.observeListenerRelease(handle, expectedPort);
      return receipt?.port === expectedPort && receipt.released === true;
    };
    bridge.kill = () => {
      if (!handle) return false;
      try {
        return handle.requestStop() === true;
      } catch {
        return false;
      }
    };
    // Supervisor registers custody and callbacks immediately before physical admission.
    bridge.admit = () => {
      try {
        handle = owner.launch(
          Object.freeze({
            executable,
            entry,
            cwd,
            env: environment,
            deadlineMs: owner.deadlineMs,
          }),
          Object.freeze({
            stdout(chunk) {
              if (failed || closed) return;
              if (!(chunk instanceof Uint8Array)) return fail();
              bytes += chunk.byteLength;
              if (bytes > maxOutputBytes) return fail();
              pending += decoder.write(chunk);
              let end;
              while ((end = pending.indexOf('\n')) >= 0) {
                const line = pending.slice(0, end).replace(/\r$/, '');
                pending = pending.slice(end + 1);
                if (line !== banner || bannerSeen) return fail();
                bannerSeen = true;
              }
              // No arbitrary trailing output is accepted after the sole banner.
              if (bannerSeen && pending.length) return fail();
              acknowledge();
            },
            stderr(chunk) {
              if (!(chunk instanceof Uint8Array) || chunk.byteLength) fail();
            },
            rootClose() {
              if (!ready) fail();
              // Root close alone NEVER emits supervisor close.
            },
            treeClose(receipt) {
              if (closed) return;
              if (receipt?.complete !== true || receipt.descendants !== 0) return fail();
              closed = true;
              if (!ready) fail();
              bridge.emit('close', receipt.code ?? null, receipt.signal ?? null);
            },
            error: fail,
          }),
        );
        if (
          !handle ||
          typeof handle.endStdin !== 'function' ||
          typeof handle.requestStop !== 'function'
        )
          return fail();
        Promise.resolve(handle.endStdin(payload)).then(() => {
          delivered = true;
          acknowledge();
        }, fail);
      } catch {
        fail();
      }
    };
    return bridge;
  };
  const supervisor = createRestartSupervisor({
    readinessMs,
    closeMs,
    spawnChild: transport,
    admitChild: (bridge) => bridge.admit(),
    shutdownSignal,
    observeListenerRelease: shutdownSignal && ((bridge) => bridge.observeListenerRelease()),
    async start({ launch }) {
      await new Promise((resolve) => setImmediate(resolve));
      if (adapterIncomplete) throw new Error('Staff transport incomplete');
      // launch checks the shutdown latch before issuing a token and admitting the owner
      // synchronously. A cancelled or timed-out start therefore owns no transport.
      return launch('owned-staff-transport', []);
    },
  });
  const project = (state) =>
    adapterIncomplete
      ? Object.freeze({
          ...state,
          stage: 'incomplete',
          incomplete: state.incomplete ?? adapterIncomplete,
        })
      : state;
  return Object.freeze({
    start: async () => project(await supervisor.start()),
    restart: async () => project(await supervisor.restart()),
    stop: async (token) => project(await supervisor.stop(token)),
    snapshot: () => project(supervisor.snapshot()),
  });
}

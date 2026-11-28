/**
 * Timing arithmetic/state only. This module authenticates no lease, clock
 * evidence, target, effect or actual exit. It is not an invocation capability.
 * No current CLI/transport imports it. Future trusted admission must separately
 * verify the selected evidence/one-shot claim and actual resource-release proof.
 */
export interface CommandClock {
  monotonicNow(): number;
  wallNow(): number;
}
export interface CommandStart {
  readonly startedAtMono: number;
  readonly sampledAtMono: number;
  readonly wallSampleUtcMs: number;
}
interface CapturedStart {
  readonly clock: CommandClock;
  used: boolean;
}
const starts = new WeakMap<CommandStart, CapturedStart>();

/** Call before future loader/init work. Serialized/cross-process samples refuse. */
export function captureCommandStart(clock: CommandClock): CommandStart {
  const startedAtMono = clock.monotonicNow();
  const wallSampleUtcMs = clock.wallNow();
  const sampledAtMono = clock.monotonicNow();
  if (
    !Number.isFinite(startedAtMono) ||
    startedAtMono < 0 ||
    !Number.isFinite(sampledAtMono) ||
    sampledAtMono < startedAtMono ||
    !Number.isSafeInteger(wallSampleUtcMs)
  ) {
    throw new Error('Invalid paired command clock sample');
  }
  const start = Object.freeze({ startedAtMono, sampledAtMono, wallSampleUtcMs });
  starts.set(start, { clock, used: false });
  return start;
}

export interface BudgetTimingLease {
  readonly leaseId: string;
  readonly nonce: string;
  readonly notBeforeUtcMs: number;
  readonly startByUtcMs: number;
  readonly expiresAtUtcMs: number;
}
/** Explicit arithmetic inputs; a nonempty reference is NOT clock authentication. */
export interface ClockUncertainty {
  readonly evidenceRef: string;
  readonly uncertaintyMs: number;
  readonly maximumMs: number;
}
export interface BudgetNarrowing {
  readonly totalMs?: number;
  readonly executionMs?: number;
}
export interface CommandBudgetSnapshot {
  readonly phase: 'executing' | 'stopping' | 'unknown';
  readonly startedAtMono: number;
  readonly executionDeadlineMono: number;
  readonly totalDeadlineMono: number;
  readonly cleanupDeadlineMono: number | undefined;
  readonly activeExecution: boolean;
  readonly activeCleanup: number;
  readonly failureRecorded: boolean;
  readonly firstFailure: unknown;
}
export interface CommandBudgetState {
  inspect(): CommandBudgetSnapshot;
  /** No timer/cancellation is supplied. Adapter must bound and own the actual work. */
  runExecution<T>(localCapMs: number, work: (remainingMs: () => number) => Promise<T>): Promise<T>;
  /** Irreversible; all terminal drains share one included cleanup window. */
  stop(cause?: unknown): void;
  /** Only future adapter-owned close/drain work belongs here, never new effects. */
  runCleanup<T>(localCapMs: number, work: (remainingMs: () => number) => Promise<T>): Promise<T>;
  markUnknown(cause: unknown): void;
  /** Timing predicate only. Does not attest actual exits or clear external custody. */
  assertTimingComplete(): void;
}

const totalCeilingMs = 120000;
const executionCeilingMs = 105000;
const cleanupReserveMs = 15000;
function usableTime(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}
function positiveCap(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error('Positive finite stage cap required');
}
function narrowed(value: number | undefined, ceiling: number): number {
  const result = value === undefined ? ceiling : value;
  positiveCap(result);
  if (result > ceiling) throw new Error('Command budget cannot be widened');
  return result;
}

/**
 * Constructs no authority. Even arbitrary synthetic lease/evidence values can
 * only produce timing state; the trusted launcher/producer seam is still absent.
 */
export function createCommandBudgetState(
  start: CommandStart,
  lease: BudgetTimingLease,
  uncertainty: ClockUncertainty | undefined,
  narrowing: BudgetNarrowing = {},
): CommandBudgetState {
  const captured = starts.get(start);
  if (!captured || captured.used) throw new Error('Command start is foreign or already consumed');
  captured.used = true;
  const clock = captured.clock;
  // Read externally supplied fields once, before validation or derivation. A
  // getter/Proxy may mutate its source during this snapshot, never these values.
  const { startedAtMono, sampledAtMono, wallSampleUtcMs } = start;
  const { leaseId, nonce, notBeforeUtcMs, startByUtcMs, expiresAtUtcMs } = lease;
  const { evidenceRef, uncertaintyMs, maximumMs } = uncertainty ?? {};
  const { totalMs: requestedTotalMs, executionMs: requestedExecutionMs } = narrowing;
  const narrowingKeys = Object.keys(narrowing);
  if (
    !uncertainty ||
    typeof evidenceRef !== 'string' ||
    !evidenceRef.trim() ||
    typeof uncertaintyMs !== 'number' ||
    !Number.isSafeInteger(uncertaintyMs) ||
    uncertaintyMs < 0 ||
    typeof maximumMs !== 'number' ||
    !Number.isSafeInteger(maximumMs) ||
    maximumMs < 0 ||
    uncertaintyMs > maximumMs
  ) {
    throw new Error('Explicit known clock uncertainty and finite maximum required');
  }
  if (typeof leaseId !== 'string' || !leaseId.trim() || leaseId !== nonce)
    throw new Error('Exact leaseId/nonce equality required');
  if (
    ![notBeforeUtcMs, startByUtcMs, expiresAtUtcMs].every(Number.isSafeInteger) ||
    notBeforeUtcMs > startByUtcMs ||
    startByUtcMs >= expiresAtUtcMs
  ) {
    throw new Error('Ordered finite lease timestamps required');
  }
  const sampleSpan = sampledAtMono - startedAtMono;
  const lower0 = wallSampleUtcMs - uncertaintyMs - sampleSpan;
  const upper0 = wallSampleUtcMs + uncertaintyMs;
  if (
    ![sampleSpan, lower0, upper0].every(usableTime) ||
    lower0 < notBeforeUtcMs ||
    upper0 > startByUtcMs ||
    upper0 >= expiresAtUtcMs
  )
    throw new Error('Uncertain command start is outside lease eligibility');
  if (narrowingKeys.some((key) => !['totalMs', 'executionMs'].includes(key)))
    throw new Error('Unknown command budget narrowing field');
  const totalMs = narrowed(requestedTotalMs, totalCeilingMs);
  const executionMs = narrowed(requestedExecutionMs, executionCeilingMs);
  const leaseMono =
    startedAtMono + Math.max(0, expiresAtUtcMs - wallSampleUtcMs - uncertaintyMs - sampleSpan);
  const totalD = Math.min(startedAtMono + totalMs, leaseMono);
  const execD = Math.min(startedAtMono + executionMs, totalD - cleanupReserveMs);
  if (
    ![leaseMono, totalD, execD].every(usableTime) ||
    execD <= startedAtMono ||
    totalD <= execD ||
    totalD - startedAtMono > totalMs ||
    execD - startedAtMono > executionMs
  )
    throw new Error('Command budget cutoffs are not finite usable bounds');
  let lastMono = clock.monotonicNow();
  if (!usableTime(lastMono) || lastMono < sampledAtMono)
    throw new Error('Command monotonic clock regressed before construction');
  const latestWall = upper0 + lastMono - startedAtMono;
  if (!usableTime(latestWall) || latestWall >= expiresAtUtcMs || execD <= lastMono)
    throw new Error('Lease/execution expired or included cleanup reserve unavailable');

  let phase: CommandBudgetSnapshot['phase'] = 'executing';
  let cleanupD: number | undefined;
  let activeExecution: symbol | undefined;
  const activeCleanup = new Set<symbol>();
  let clockRead: { reentered: boolean } | undefined;
  let failureRecorded = false;
  let firstFailure: unknown;
  function remember(cause: unknown): void {
    if (!failureRecorded) {
      failureRecorded = true;
      firstFailure = cause;
    }
  }
  function now(): number {
    if (clockRead) {
      clockRead.reentered = true;
      const error = new Error('Command monotonic clock read is reentrant');
      remember(error);
      cleanupD ??= Math.min(totalD, lastMono + cleanupReserveMs);
      phase = 'unknown';
      throw error;
    }
    const read = { reentered: false };
    clockRead = read;
    try {
      const value = clock.monotonicNow();
      if (read.reentered || !usableTime(value) || value < lastMono)
        throw new Error('Command monotonic clock is invalid, regressed or reentrant');
      lastMono = value;
      return value;
    } catch (cause) {
      remember(cause);
      cleanupD ??= Math.min(totalD, lastMono + cleanupReserveMs);
      phase = 'unknown';
      throw cause;
    } finally {
      if (clockRead === read) clockRead = undefined;
    }
  }
  function stopping(at: number, entering = phase === 'executing'): void {
    cleanupD ??= Math.min(totalD, at + cleanupReserveMs);
    if (entering) phase = 'stopping';
    if (at >= totalD || at >= cleanupD) {
      remember(new Error('Command cleanup deadline expired; release UNKNOWN'));
      phase = 'unknown';
    }
    if (entering && at >= execD) remember(new Error('Command execution deadline expired'));
  }
  function stop(...causes: unknown[]): void {
    if (causes.length) remember(causes[0]);
    const entering = phase === 'executing';
    if (entering) phase = 'stopping';
    stopping(now(), entering);
  }
  function fail(cause: unknown, unknown = false): void {
    remember(cause);
    if (unknown) phase = 'unknown';
    else if (phase === 'executing') phase = 'stopping';
    try {
      stopping(now());
    } catch {
      // Clock failure is recorded but never masks an earlier operation failure.
      cleanupD ??= Math.min(totalD, lastMono + cleanupReserveMs);
      phase = 'unknown';
    }
    if (unknown) phase = 'unknown';
  }
  function stageRemaining(deadline: number, execution: boolean): number {
    const at = now();
    if (execution && phase !== 'executing') throw new Error('Command execution is stopped');
    if (at >= deadline) {
      const error = new Error(
        execution
          ? 'Command execution/stage deadline expired'
          : 'Command cleanup/stage deadline expired',
      );
      fail(error, !execution);
      throw error;
    }
    const remaining = Math.floor(deadline - at);
    if (!usableTime(remaining) || remaining <= 0) {
      const error = new Error('No whole millisecond remains for dispatch');
      fail(error, !execution);
      throw error;
    }
    return remaining;
  }
  return Object.freeze({
    inspect: () =>
      Object.freeze({
        phase,
        startedAtMono: startedAtMono,
        executionDeadlineMono: execD,
        totalDeadlineMono: totalD,
        cleanupDeadlineMono: cleanupD,
        activeExecution: activeExecution !== undefined,
        activeCleanup: activeCleanup.size,
        failureRecorded,
        firstFailure,
      }),
    async runExecution<T>(
      localCapMs: number,
      work: (remainingMs: () => number) => Promise<T>,
    ): Promise<T> {
      const reservation = Symbol('execution');
      const ownsReservation = activeExecution === undefined;
      if (ownsReservation) activeExecution = reservation;
      try {
        positiveCap(localCapMs);
        if (phase !== 'executing' || !ownsReservation)
          throw new Error('Command execution stopped or reentrant');
        const deadline = Math.min(execD, now() + localCapMs);
        stageRemaining(deadline, true);
        // Clock callbacks may stop/poison the state; the last guard must precede work.
        if (phase !== 'executing') throw new Error('Command execution is stopped');
        const result = await work(() => stageRemaining(deadline, true));
        stageRemaining(deadline, true);
        return result;
      } catch (error) {
        fail(error);
        throw error;
      } finally {
        if (activeExecution === reservation) activeExecution = undefined;
      }
    },
    stop,
    async runCleanup<T>(
      localCapMs: number,
      work: (remainingMs: () => number) => Promise<T>,
    ): Promise<T> {
      const reservation = Symbol('cleanup');
      activeCleanup.add(reservation);
      try {
        positiveCap(localCapMs);
        stop();
        if (cleanupD === undefined) throw new Error('Missing terminal cleanup deadline');
        const deadline = Math.min(cleanupD, now() + localCapMs);
        stageRemaining(deadline, false);
        const result = await work(() => stageRemaining(deadline, false));
        stageRemaining(deadline, false);
        return result;
      } catch (error) {
        fail(error, true);
        throw error;
      } finally {
        activeCleanup.delete(reservation);
      }
    },
    markUnknown(cause: unknown): void {
      fail(cause, true);
    },
    assertTimingComplete(): void {
      if (failureRecorded) throw firstFailure;
      if (phase !== 'stopping' || activeExecution || activeCleanup.size || cleanupD === undefined) {
        const error = new Error('Timing completion cannot bypass pending work or stopping');
        fail(error, true);
        throw error;
      }
      stageRemaining(cleanupD, false);
      // The clock callback itself can start cleanup or record a failure.
      if (failureRecorded) throw firstFailure;
      if (phase !== 'stopping' || activeExecution || activeCleanup.size) {
        const error = new Error('Timing completion cannot bypass pending work or stopping');
        fail(error, true);
        throw error;
      }
      // No owner/resource/lease is released here. Integration must prove exits.
    },
  });
}

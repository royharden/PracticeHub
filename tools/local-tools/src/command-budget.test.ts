import { describe, expect, it } from 'vitest';
import {
  captureCommandStart,
  createCommandBudgetState,
  type BudgetTimingLease,
  type ClockUncertainty,
} from './command-budget.js';

// what_bug_this_catches: per-call timeout renewal, early cleanup reserve reuse,
// uncertain lease starts, late lazy dispatch, and clock/cleanup errors masking
// an earlier refusal. These are synthetic arithmetic/state tests, not host-clock
// trust, actual process exit, cancellation, or hard-return-time evidence.
function fixture(sampleSpan = 0) {
  const clock = {
    time: 0,
    wall: 1_000_000,
    wallReads: 0,
    monotonicNow() {
      return this.time;
    },
    wallNow() {
      this.wallReads++;
      this.time += sampleSpan;
      return this.wall;
    },
  };
  const start = captureCommandStart(clock);
  const lease: BudgetTimingLease = {
    leaseId: 'synthetic-A',
    nonce: 'synthetic-A',
    notBeforeUtcMs: clock.wall - 1000,
    startByUtcMs: clock.wall + 1000,
    expiresAtUtcMs: clock.wall + 300000,
  };
  const uncertainty: ClockUncertainty = {
    evidenceRef: 'synthetic arithmetic only',
    uncertaintyMs: 0,
    maximumMs: 1000,
  };
  return { clock, start, lease, uncertainty };
}

describe('command clock/lease arithmetic, without admission authority', () => {
  it('charges loader delay to the original start and uses exact policy ceilings', async () => {
    const f = fixture();
    f.clock.time = 3000;
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    expect(state.inspect()).toMatchObject({
      startedAtMono: 0,
      executionDeadlineMono: 105000,
      totalDeadlineMono: 120000,
    });
    await state.runExecution(110000, async (remaining) => {
      expect(remaining()).toBe(102000);
      f.clock.time = 4000;
    });
    state.stop();
    expect(state.inspect().cleanupDeadlineMono).toBe(19000);
    state.assertTimingComplete();
  });

  it('shares one execution pool across sequential calls instead of renewing timeouts', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    await state.runExecution(110000, async () => {
      f.clock.time = 60000;
    });
    await state.runExecution(110000, async (remaining) => {
      expect(remaining()).toBe(45000);
      f.clock.time = 104999;
    });
    let calls = 0;
    f.clock.time = 105000;
    await expect(
      state.runExecution(110000, async () => {
        calls++;
      }),
    ).rejects.toThrow(/deadline/);
    expect(calls).toBe(0);
    expect(state.inspect().phase).toBe('stopping');
  });

  it('honors a smaller fixed stage limit and refuses nested dispatch after an await', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    let laterEffects = 0;
    await expect(
      state.runExecution(1000, async (remaining) => {
        await Promise.resolve();
        f.clock.time = 1000;
        remaining();
        laterEffects++;
      }),
    ).rejects.toThrow(/stage deadline/);
    expect(laterEffects).toBe(0);
    expect(state.inspect().phase).toBe('stopping');
  });

  it('rejects a result delivered at its fixed local cutoff rather than reporting success', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    await expect(
      state.runExecution(500, async () => {
        f.clock.time = 500;
        return 'late';
      }),
    ).rejects.toThrow(/deadline/);
    expect(state.inspect().failureRecorded).toBe(true);
  });

  it('narrows by lease expiry, uncertainty and paired sampling while retaining the reserve', () => {
    const f = fixture(5);
    const state = createCommandBudgetState(
      f.start,
      { ...f.lease, expiresAtUtcMs: f.clock.wall + 60000 },
      { ...f.uncertainty, uncertaintyMs: 10 },
    );
    expect(state.inspect()).toMatchObject({
      totalDeadlineMono: 59985,
      executionDeadlineMono: 44985,
    });
  });

  it('allows only caller narrowing without reducing the included cleanup reserve', () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty, {
      totalMs: 60000,
    });
    expect(state.inspect().executionDeadlineMono).toBe(45000);
    expect(state.inspect().totalDeadlineMono).toBe(60000);
    const g = fixture();
    expect(
      createCommandBudgetState(g.start, g.lease, g.uncertainty, { executionMs: 2000 }).inspect()
        .executionDeadlineMono,
    ).toBe(2000);
  });

  it.each([
    { totalMs: 120001 },
    { executionMs: 105001 },
    { totalMs: 15000 },
    { totalMs: 0 },
    { executionMs: Number.NaN },
    { executionMs: 0 },
    { executionMs: Number.POSITIVE_INFINITY },
    { totalMs: 120000, cleanupReserveMs: 1 },
  ])('refuses widening, missing reserve or invalid narrowing %j', (narrowing) => {
    const f = fixture();
    expect(() => createCommandBudgetState(f.start, f.lease, f.uncertainty, narrowing)).toThrow();
  });

  it.each([
    undefined,
    { evidenceRef: '', uncertaintyMs: 0, maximumMs: 0 },
    { evidenceRef: 'synthetic', uncertaintyMs: -1, maximumMs: 10 },
    { evidenceRef: 'synthetic', uncertaintyMs: Number.NaN, maximumMs: 10 },
    { evidenceRef: 'synthetic', uncertaintyMs: 11, maximumMs: 10 },
    { evidenceRef: 'synthetic', uncertaintyMs: 0, maximumMs: Number.POSITIVE_INFINITY },
  ])('refuses unknown or nonfinite declared uncertainty %j', (uncertainty) => {
    const f = fixture();
    expect(() => createCommandBudgetState(f.start, f.lease, uncertainty)).toThrow(/uncertainty/);
  });

  it('refuses uncertain notBefore overlap even when the raw wall sample would pass', () => {
    const f = fixture(5);
    expect(() =>
      createCommandBudgetState(
        f.start,
        { ...f.lease, notBeforeUtcMs: f.clock.wall - 10 },
        { ...f.uncertainty, uncertaintyMs: 10 },
      ),
    ).toThrow(/eligibility/);
  });

  it('refuses uncertain startBy overlap even when the raw wall sample would pass', () => {
    const f = fixture();
    expect(() =>
      createCommandBudgetState(
        f.start,
        { ...f.lease, startByUtcMs: f.clock.wall + 5 },
        { ...f.uncertainty, uncertaintyMs: 10 },
      ),
    ).toThrow(/eligibility/);
  });

  it('accepts conservative start boundaries at equality and rejects expiry equality after loading', () => {
    const f = fixture(5);
    expect(
      createCommandBudgetState(
        f.start,
        { ...f.lease, notBeforeUtcMs: f.clock.wall - 15, startByUtcMs: f.clock.wall + 10 },
        { ...f.uncertainty, uncertaintyMs: 10 },
      ).inspect().phase,
    ).toBe('executing');
    const g = fixture();
    g.clock.time = 20000;
    expect(() =>
      createCommandBudgetState(
        g.start,
        { ...g.lease, expiresAtUtcMs: g.clock.wall + 20000 },
        g.uncertainty,
      ),
    ).toThrow(/expired/);
  });

  it.each([
    { notBeforeUtcMs: 1002000 },
    { startByUtcMs: 1300000, expiresAtUtcMs: 1300000 },
    { expiresAtUtcMs: Number.NaN },
    { startByUtcMs: Number.POSITIVE_INFINITY },
    { nonce: 'different' },
    { leaseId: '' },
    { leaseId: ' synthetic-A' },
  ])('refuses reordered/nonfinite lease or nonexact identity %j', (change) => {
    const f = fixture();
    expect(() =>
      createCommandBudgetState(f.start, { ...f.lease, ...change }, f.uncertainty),
    ).toThrow();
  });

  it('never rereads wall time or extends deadlines after wall rollback/progress', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    f.clock.wall = -1000000;
    f.clock.time = 10000;
    await state.runExecution(110000, async (remaining) => {
      expect(remaining()).toBe(95000);
    });
    expect(f.clock.wallReads).toBe(1);
    expect(state.inspect().totalDeadlineMono).toBe(120000);
  });

  it('cannot renew a constructed deadline by mutating lease or caller inputs', () => {
    const f = fixture();
    const lease = { ...f.lease, expiresAtUtcMs: f.clock.wall + 60000 };
    const narrowing = { totalMs: 100000 };
    const state = createCommandBudgetState(f.start, lease, f.uncertainty, narrowing);
    lease.expiresAtUtcMs = f.clock.wall + 900000;
    narrowing.totalMs = 120000;
    expect(state.inspect()).toMatchObject({
      totalDeadlineMono: 60000,
      executionDeadlineMono: 45000,
    });
    state.stop();
    f.clock.time = 1000;
    state.stop();
    expect(state.inspect().cleanupDeadlineMono).toBe(15000);
  });

  it('refuses a copied/cross-process sample and reuse of the same captured start', () => {
    const f = fixture();
    expect(() => createCommandBudgetState({ ...f.start }, f.lease, f.uncertainty)).toThrow(
      /foreign/,
    );
    createCommandBudgetState(f.start, f.lease, f.uncertainty);
    expect(() => createCommandBudgetState(f.start, f.lease, f.uncertainty)).toThrow(/consumed/);
  });
});

describe('irreversible terminal timing, without actual-exit authority', () => {
  it('keeps concurrent cleanup children in the same fixed aggregate window', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    f.clock.time = 100000;
    state.stop();
    let finishFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    const first = state.runCleanup(
      10000,
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    );
    const second = state.runCleanup(
      10000,
      () =>
        new Promise<void>((resolve) => {
          finishSecond = resolve;
        }),
    );
    expect(state.inspect()).toMatchObject({ activeCleanup: 2, cleanupDeadlineMono: 115000 });
    f.clock.time = 109000;
    if (!finishFirst || !finishSecond) throw new Error('Missing synthetic child completion');
    finishFirst();
    await first;
    expect(state.inspect().activeCleanup).toBe(1);
    finishSecond();
    await second;
    await state.runCleanup(10000, async (remaining) => {
      expect(remaining()).toBe(6000);
    });
    state.assertTimingComplete();
    expect(state.inspect().cleanupDeadlineMono).toBe(115000);
  });

  it('shares one early cleanup deadline across children and repeated stop calls', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    f.clock.time = 100000;
    state.stop();
    expect(state.inspect().cleanupDeadlineMono).toBe(115000);
    await state.runCleanup(10000, async () => {
      f.clock.time = 109000;
    });
    await state.runCleanup(10000, async (remaining) => {
      expect(remaining()).toBe(6000);
      f.clock.time = 114000;
    });
    state.stop();
    expect(state.inspect().cleanupDeadlineMono).toBe(115000);
    f.clock.time = 115000;
    let calls = 0;
    await expect(
      state.runCleanup(10000, async () => {
        calls++;
      }),
    ).rejects.toThrow(/deadline/);
    expect(calls).toBe(0);
    expect(state.inspect().phase).toBe('unknown');
  });

  it('permits already-owned cleanup past execution cutoff without renewing execution', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    f.clock.time = 104000;
    state.stop();
    await state.runCleanup(10000, async () => {
      f.clock.time = 110000;
    });
    state.assertTimingComplete();
    expect(state.inspect()).toMatchObject({ phase: 'stopping', cleanupDeadlineMono: 119000 });
    let calls = 0;
    await expect(
      state.runExecution(1000, async () => {
        calls++;
      }),
    ).rejects.toThrow(/stopped/);
    expect(calls).toBe(0);
  });

  it('never treats late cleanup completion or timeout as successful release', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    f.clock.time = 104999;
    state.stop();
    await expect(
      state.runCleanup(10000, async () => {
        f.clock.time = 120000;
        return 'not exit evidence';
      }),
    ).rejects.toThrow(/deadline/);
    expect(state.inspect().phase).toBe('unknown');
    expect(() => state.assertTimingComplete()).toThrow();
  });

  it('preserves the first operation refusal through later cleanup failures', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    const original = new Error('original operation refusal');
    const cleanup = new Error('later cleanup failed');
    await expect(
      state.runExecution(1000, async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    await expect(
      state.runCleanup(1000, async () => {
        throw cleanup;
      }),
    ).rejects.toBe(cleanup);
    expect(state.inspect().firstFailure).toBe(original);
    expect(() => state.assertTimingComplete()).toThrow(original);
  });

  it('does not clear UNKNOWN when a simulated existing exit promise later resolves', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    const original = new Error('release UNKNOWN');
    state.markUnknown(original);
    await state.runCleanup(1000, async () => Promise.resolve());
    expect(state.inspect().phase).toBe('unknown');
    expect(() => state.assertTimingComplete()).toThrow(original);
  });

  it('keeps pending cleanup visible and forbids premature timing completion', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    let release: (() => void) | undefined;
    const pending = state.runCleanup(
      1000,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    expect(state.inspect().activeCleanup).toBe(1);
    expect(() => state.assertTimingComplete()).toThrow(/pending/);
    if (!release) throw new Error('Missing synthetic release');
    release();
    await pending;
    expect(state.inspect()).toMatchObject({ phase: 'unknown', activeCleanup: 0 });
    expect(() => state.assertTimingComplete()).toThrow(/pending/);
  });

  it('refuses reentrant execution without a second callback or a new clock', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    let finish: (() => void) | undefined;
    const pending = state.runExecution(
      1000,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    let calls = 0;
    await expect(
      state.runExecution(1000, async () => {
        calls++;
      }),
    ).rejects.toThrow(/reentrant/);
    if (!finish) throw new Error('Missing synthetic completion');
    finish();
    await expect(pending).rejects.toThrow(/stopped/);
    expect(calls).toBe(0);
    expect(state.inspect().executionDeadlineMono).toBe(105000);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'refuses an invalid or regressing monotonic clock before lazy work %s',
    async (time) => {
      const f = fixture();
      const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
      f.clock.time = time;
      let calls = 0;
      await expect(
        state.runExecution(1000, async () => {
          calls++;
        }),
      ).rejects.toThrow(/clock/);
      expect(calls).toBe(0);
      expect(state.inspect().phase).toBe('unknown');
    },
  );

  it('preserves original failure even when the clock throws during stopping', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    const original = new Error('primary refusal');
    await expect(
      state.runExecution(1000, async () => {
        f.clock.monotonicNow = () => {
          throw new Error('clock read failed');
        };
        throw original;
      }),
    ).rejects.toBe(original);
    expect(state.inspect()).toMatchObject({ phase: 'unknown', firstFailure: original });
    expect(() => state.assertTimingComplete()).toThrow(original);
  });
});

describe('untrusted field snapshots and callback reentry regressions', () => {
  // what_bug_this_catches: validated field rereads producing NaN or changing
  // identity/cutoffs after a Proxy/accessor has already supplied its snapshot.
  it('reads each supplied field once and uses only finite captured values', async () => {
    const f = fixture();
    const reads = new Map<string, number>();
    function once<T extends object>(label: string, value: T): T {
      return new Proxy(value, {
        get(target, key, receiver) {
          const name = `${label}.${String(key)}`;
          const count = (reads.get(name) ?? 0) + 1;
          reads.set(name, count);
          return count === 1 ? Reflect.get(target, key, receiver) : Number.NaN;
        },
      });
    }
    const state = createCommandBudgetState(
      f.start,
      once('lease', f.lease),
      once('uncertainty', f.uncertainty),
      once('narrowing', { totalMs: 60000, executionMs: 30000 }),
    );
    expect([...reads.values()]).toEqual(Array<number>(10).fill(1));
    expect(state.inspect()).toMatchObject({
      totalDeadlineMono: 60000,
      executionDeadlineMono: 30000,
    });
    await state.runExecution(1000, async (remaining) => expect(remaining()).toBe(1000));
    expect([...reads.values()].every((count) => count === 1)).toBe(true);
  });

  it('snapshots a changing uncertainty getter once without NaN timing', async () => {
    const f = fixture();
    let reads = 0;
    const state = createCommandBudgetState(f.start, f.lease, {
      ...f.uncertainty,
      get uncertaintyMs() {
        return ++reads <= 3 ? 0 : Number.NaN;
      },
    });
    expect(reads).toBe(1);
    expect(state.inspect()).toMatchObject({
      totalDeadlineMono: 120000,
      executionDeadlineMono: 105000,
    });
    await state.runExecution(1000, async (remaining) => expect(remaining()).toBe(1000));
    expect(reads).toBe(1);
  });

  it('cannot mutate already captured narrowing during Proxy key validation', () => {
    const f = fixture();
    const input = { totalMs: 60000, executionMs: 30000 };
    const narrowing = new Proxy(input, {
      ownKeys(target) {
        target.totalMs = Number.NaN;
        target.executionMs = Number.POSITIVE_INFINITY;
        return Reflect.ownKeys(target);
      },
    });
    expect(
      createCommandBudgetState(f.start, f.lease, f.uncertainty, narrowing).inspect(),
    ).toMatchObject({
      totalDeadlineMono: 60000,
      executionDeadlineMono: 30000,
    });
  });

  it('refuses an invalid captured getter and never reaches a construction clock', () => {
    const f = fixture();
    f.clock.monotonicNow = () => {
      throw new Error('unexpected clock dispatch');
    };
    expect(() =>
      createCommandBudgetState(f.start, f.lease, {
        ...f.uncertainty,
        get uncertaintyMs() {
          return Number.NaN;
        },
      }),
    ).toThrow(/uncertainty/);
  });

  it('refuses unusable derived arithmetic despite finite source samples', () => {
    const f = fixture();
    f.clock.time = Number.MAX_VALUE;
    const start = captureCommandStart(f.clock);
    expect(() => createCommandBudgetState(start, f.lease, f.uncertainty)).toThrow(/bounds/);
  });

  // what_bug_this_catches: reserve-after-clock double dispatch, and a losing
  // invocation clearing the owning invocation while its work remains pending.
  it('reserves execution before the first clock and retains that exact owner', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    let inner: Promise<unknown> | undefined;
    let innerCalls = 0;
    let outerCalls = 0;
    let observedOwner = false;
    f.clock.monotonicNow = () => {
      f.clock.monotonicNow = () => f.clock.time;
      observedOwner = state.inspect().activeExecution;
      inner = state
        .runExecution(1000, async () => {
          innerCalls++;
        })
        .catch((error) => error);
      expect(state.inspect().activeExecution).toBe(true);
      return f.clock.time;
    };
    await expect(
      state.runExecution(1000, async () => {
        outerCalls++;
      }),
    ).rejects.toThrow();
    expect(await inner).toBeInstanceOf(Error);
    expect(observedOwner).toBe(true);
    expect(innerCalls).toBe(0);
    expect(outerCalls).toBe(0);
    expect(state.inspect()).toMatchObject({ activeExecution: false, phase: 'unknown' });
  });

  it('keeps pending execution visible after a later invocation loses ownership', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    let release: (() => void) | undefined;
    const pending = state.runExecution(
      1000,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await expect(
      state.runExecution(1000, async () => {
        throw new Error('must not dispatch');
      }),
    ).rejects.toThrow(/reentrant/);
    expect(state.inspect().activeExecution).toBe(true);
    if (!release) throw new Error('Missing synthetic completion');
    release();
    await expect(pending).rejects.toThrow(/stopped/);
    expect(state.inspect().activeExecution).toBe(false);
  });

  it.each(['stop', 'unknown'] as const)(
    'does not dispatch when a clock callback enters %s',
    async (mode) => {
      const f = fixture();
      const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
      const primary = new Error('primary unknown');
      let calls = 0;
      f.clock.monotonicNow = () => {
        f.clock.monotonicNow = () => f.clock.time;
        if (mode === 'stop') state.stop();
        else state.markUnknown(primary);
        return f.clock.time;
      };
      await expect(
        state.runExecution(1000, async () => {
          calls++;
        }),
      ).rejects.toThrow(/clock/);
      expect(calls).toBe(0);
      expect(state.inspect()).toMatchObject({ phase: 'unknown', activeExecution: false });
      if (mode === 'unknown') expect(state.inspect().firstFailure).toBe(primary);
    },
  );

  it('makes stop irreversible before its clock can attempt execution', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    let nested: Promise<unknown> | undefined;
    let calls = 0;
    f.clock.monotonicNow = () => {
      f.clock.monotonicNow = () => f.clock.time;
      expect(state.inspect().phase).toBe('stopping');
      nested = state
        .runExecution(1000, async () => {
          calls++;
        })
        .catch((error) => error);
      return f.clock.time;
    };
    expect(() => state.stop()).toThrow(/clock/);
    expect(await nested).toBeInstanceOf(Error);
    expect(calls).toBe(0);
    expect(state.inspect().phase).toBe('unknown');
  });

  it('reserves cleanup before clock reentry and releases only its own reservation', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    let release: (() => void) | undefined;
    const pending = state.runCleanup(
      1000,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let nested: Promise<unknown> | undefined;
    let calls = 0;
    f.clock.monotonicNow = () => {
      f.clock.monotonicNow = () => f.clock.time;
      expect(state.inspect().activeCleanup).toBe(2);
      nested = state
        .runCleanup(1000, async () => {
          calls++;
        })
        .catch((error) => error);
      expect(state.inspect().activeCleanup).toBe(2);
      return f.clock.time;
    };
    await expect(
      state.runCleanup(1000, async () => {
        calls++;
      }),
    ).rejects.toThrow(/clock/);
    expect(await nested).toBeInstanceOf(Error);
    expect(calls).toBe(0);
    expect(state.inspect().activeCleanup).toBe(1);
    if (!release) throw new Error('Missing synthetic completion');
    release();
    await pending;
    expect(state.inspect()).toMatchObject({ phase: 'unknown', activeCleanup: 0 });
  });

  it('preserves primary failure when terminal clock reentry attempts cleanup', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    const primary = new Error('primary operation failure');
    let nested: Promise<unknown> | undefined;
    await expect(
      state.runExecution(1000, async () => {
        f.clock.monotonicNow = () => {
          f.clock.monotonicNow = () => f.clock.time;
          nested = state
            .runCleanup(1000, async () => {
              throw new Error('must not dispatch');
            })
            .catch((error) => error);
          return f.clock.time;
        };
        throw primary;
      }),
    ).rejects.toBe(primary);
    expect(await nested).toBeInstanceOf(Error);
    expect(state.inspect()).toMatchObject({
      firstFailure: primary,
      phase: 'unknown',
      activeExecution: false,
      activeCleanup: 0,
    });
  });

  it('rechecks completion after a clock callback attempts new cleanup', async () => {
    const f = fixture();
    const state = createCommandBudgetState(f.start, f.lease, f.uncertainty);
    state.stop();
    let nested: Promise<unknown> | undefined;
    f.clock.monotonicNow = () => {
      f.clock.monotonicNow = () => f.clock.time;
      nested = state
        .runCleanup(1000, async () => {
          throw new Error('must not dispatch');
        })
        .catch((error) => error);
      return f.clock.time;
    };
    expect(() => state.assertTimingComplete()).toThrow(/clock/);
    expect(await nested).toBeInstanceOf(Error);
    expect(state.inspect()).toMatchObject({ phase: 'unknown', activeCleanup: 0 });
  });
});

import type { DrillKind, DrillRun, DrillVerdict } from './types.js';

export interface ExpectedDrillSlot {
  readonly drillId: string;
  readonly kind: DrillKind;
  /** Exact canonical UTC ISO timestamp, including three millisecond digits. */
  readonly scheduledAt: string;
}

export type DrillSlotReason =
  | 'INVALID_EXPECTED_SLOT'
  | 'DUPLICATE_EXPECTED_SLOT'
  | 'CONFLICTING_DRILL_KIND'
  | 'MISSING_RUN'
  | 'DUPLICATE_RUN'
  | 'INVALID_MATCHING_RUN'
  | 'FAILED_RUN'
  | 'SKIPPED_RUN';

export type DrillWindowReason =
  | 'INVALID_EXPECTED_WINDOW'
  | 'EMPTY_EXPECTED_WINDOW'
  | 'MISSING_REQUIRED_KIND'
  | 'INVALID_RUNS'
  | 'INVALID_RUN'
  | 'INPUT_INSPECTION_FAILED';

export interface DrillSlotFinding {
  readonly expectedIndex: number;
  readonly slot: ExpectedDrillSlot | null;
  readonly matchingRunIndexes: readonly number[];
  readonly reasons: readonly DrillSlotReason[];
  readonly blocked: boolean;
}

export interface DrillWindowIssue {
  readonly code: DrillWindowReason;
  readonly kind?: DrillKind;
  readonly runIndex?: number;
}

export interface DrillWindowAssessment {
  readonly blocked: boolean;
  readonly issues: readonly DrillWindowIssue[];
  /** Exactly one finding per supplied expected slot, in supplied order. */
  readonly findings: readonly DrillSlotFinding[];
}

const REQUIRED_KINDS: readonly DrillKind[] = ['failover', 'restore', 'kill-switch', 'degraded'];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function drillId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function canonicalUTC(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function kind(value: unknown): value is DrillKind {
  return REQUIRED_KINDS.some((entry) => entry === value);
}

function verdict(value: unknown): value is DrillVerdict {
  return value === 'passed' || value === 'failed' || value === 'skipped';
}

function key(id: string, scheduledAt: string): string {
  // Tuple encoding preserves identity even when IDs contain punctuation.
  return JSON.stringify([id, scheduledAt]);
}

function expectedSlot(value: unknown): ExpectedDrillSlot | null {
  try {
    if (!record(value)) return null;
    const id = value['drillId'];
    const scheduledAt = value['scheduledAt'];
    const drillKind = value['kind'];
    return drillId(id) && canonicalUTC(scheduledAt) && kind(drillKind)
      ? { drillId: id, scheduledAt, kind: drillKind }
      : null;
  } catch {
    return null;
  }
}

interface InspectedRun {
  readonly key: string | null;
  readonly valid: boolean;
  readonly verdict: DrillVerdict | null;
  readonly index: number;
}

function inspectRun(value: unknown, index: number): InspectedRun {
  try {
    if (record(value)) {
      const id = value['drillId'];
      const scheduledAt = value['scheduledAt'];
      const runVerdict = value['verdict'];
      const startedAt = value['startedAt'];
      const finding = value['finding'];
      const identity = drillId(id) && canonicalUTC(scheduledAt) ? key(id, scheduledAt) : null;
      return {
        key: identity,
        index,
        verdict: verdict(runVerdict) ? runVerdict : null,
        valid:
          identity !== null &&
          verdict(runVerdict) &&
          (startedAt === null || canonicalUTC(startedAt)) &&
          typeof value['releaseBlocking'] === 'boolean' &&
          (finding === null || typeof finding === 'string') &&
          value['synthetic'] === true,
      };
    }
  } catch {
    // No raw exceptions, record values or exception text enter the assessment.
  }
  return { key: null, index, verdict: null, valid: false };
}

/**
 * Assess only an explicit caller-supplied window. No clock, scheduler, registry,
 * I/O or release admission. The caller must bind expected IDs/kinds to its registry.
 * A well-formed unrelated historical run is ignored; malformed records block globally.
 * Failed/skipped evidence blocks regardless of releaseBlocking; a passing record's
 * boolean flag alone does not change its verdict (as in the existing release gate).
 */
export function assessDrillWindow(
  expected: readonly ExpectedDrillSlot[],
  runs: readonly DrillRun[],
): DrillWindowAssessment {
  try {
    return assess(expected, runs);
  } catch {
    // Includes hostile array access/iteration: refuse without leaking exception text.
    return { blocked: true, issues: [{ code: 'INPUT_INSPECTION_FAILED' }], findings: [] };
  }
}

function assess(expected: unknown, runs: unknown): DrillWindowAssessment {
  const issues: DrillWindowIssue[] = [];
  const slots: (ExpectedDrillSlot | null)[] = [];
  if (!Array.isArray(expected)) {
    issues.push({ code: 'INVALID_EXPECTED_WINDOW' });
  } else {
    const expectedLength = expected.length;
    if (expectedLength === 0) issues.push({ code: 'EMPTY_EXPECTED_WINDOW' });
    // Numeric access retains sparse positions and cannot be masked by a caller iterator.
    for (let index = 0; index < expectedLength; index += 1) {
      slots.push(expectedSlot(expected[index]));
    }
  }

  const slotCounts = new Map<string, number>();
  const kindsById = new Map<string, Set<DrillKind>>();
  const coveredKinds = new Set<DrillKind>();
  for (const slot of slots) {
    if (slot === null) continue;
    const identity = key(slot.drillId, slot.scheduledAt);
    slotCounts.set(identity, (slotCounts.get(identity) ?? 0) + 1);
    const kinds = kindsById.get(slot.drillId) ?? new Set<DrillKind>();
    kinds.add(slot.kind);
    kindsById.set(slot.drillId, kinds);
    coveredKinds.add(slot.kind);
  }
  for (const required of REQUIRED_KINDS) {
    if (!coveredKinds.has(required)) issues.push({ code: 'MISSING_REQUIRED_KIND', kind: required });
  }

  const bySlot = new Map<string, InspectedRun[]>();
  if (!Array.isArray(runs)) {
    issues.push({ code: 'INVALID_RUNS' });
  } else {
    const runsLength = runs.length;
    for (let index = 0; index < runsLength; index += 1) {
      const run = inspectRun(runs[index], index);
      if (!run.valid) issues.push({ code: 'INVALID_RUN', runIndex: index });
      if (run.key !== null) {
        const matching = bySlot.get(run.key) ?? [];
        matching.push(run);
        bySlot.set(run.key, matching);
      }
    }
  }

  const findings = slots.map((slot, expectedIndex): DrillSlotFinding => {
    if (slot === null) {
      return {
        expectedIndex,
        slot,
        matchingRunIndexes: [],
        reasons: ['INVALID_EXPECTED_SLOT'],
        blocked: true,
      };
    }
    const identity = key(slot.drillId, slot.scheduledAt);
    const matching = bySlot.get(identity) ?? [];
    const reasons: DrillSlotReason[] = [];
    if ((slotCounts.get(identity) ?? 0) > 1) reasons.push('DUPLICATE_EXPECTED_SLOT');
    if ((kindsById.get(slot.drillId)?.size ?? 0) > 1) reasons.push('CONFLICTING_DRILL_KIND');
    if (matching.length === 0) reasons.push('MISSING_RUN');
    if (matching.length > 1) reasons.push('DUPLICATE_RUN');
    if (matching.some((run) => !run.valid)) reasons.push('INVALID_MATCHING_RUN');
    if (matching.some((run) => run.verdict === 'failed')) reasons.push('FAILED_RUN');
    if (matching.some((run) => run.verdict === 'skipped')) reasons.push('SKIPPED_RUN');
    return {
      expectedIndex,
      slot,
      matchingRunIndexes: matching.map((run) => run.index),
      reasons,
      blocked: reasons.length > 0,
    };
  });
  return {
    blocked: issues.length > 0 || findings.some((finding) => finding.blocked),
    issues,
    findings,
  };
}

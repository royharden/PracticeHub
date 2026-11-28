import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { SchedulingRecoveryContractError, assertExactKeys } from '../types.js';

export const fixtureClasses = ['HAPPY', 'BOUNDARY', 'FAILURE', 'RECOVERY'] as const;
export type FixtureClass = (typeof fixtureClasses)[number];

export const clauseContracts = {
  'REQ-PLAT-006': {
    AC1: 'outage-pending-not-confirmed',
    AC2: 'authoritative-reconciliation',
    AC3: 'durable-escalation-descriptor',
    EX1: 'bounded-non-alternating-retry',
  },
  'REQ-SCH-002': {
    AC1: 'pending-intent-completeness',
    AC2: 'forward:WP-040',
    AC3: 'forward:WP-040',
    EX1: 'unknown-write-reconciliation-fence',
  },
  'REQ-SCH-004': {
    AC1: 'forward:WP-040',
    AC2: 'forward:WP-040',
    AC3: 'forward:WP-040',
    EX1: 'forward:WP-040',
  },
  'REQ-SCH-023': {
    AC1: 'forward:WP-044',
    AC2: 'forward:WP-022',
    AC3: 'forward:WP-040',
    EX1: 'forward:WP-044',
  },
  'REQ-SCH-031': {
    AC1: 'forward:WP-040',
    AC2: 'forward:WP-040',
    AC3: 'forward:WP-040',
    AC4: 'forward:WP-040',
    AC5: 'forward:WP-040',
    AC6: 'forward:WP-040',
    AC7: 'forward:WP-040',
    AC8: 'forward:WP-040',
    EX1: 'attempt-time-consent-gate',
    EX2: 'forward:WP-040',
    EX3: 'forward:WP-040',
    EX4: 'forward:WP-040',
  },
  'REQ-SCH-032': {
    AC1: 'forward:WP-022',
    AC2: 'forward:WP-040',
    AC3: 'forward:WP-022',
    AC4: 'forward:WP-040',
    AC5: 'forward:WP-040',
    AC6: 'forward:WP-040',
    AC7: 'forward:WP-040',
    EX1: 'forward:WP-040',
    EX2: 'forward:WP-040',
    EX3: 'forward:WP-040',
    EX4: 'forward:WP-040',
  },
  'REQ-SCH-033': {
    AC1: 'attempt-time-consent-gate',
    AC2: 'forward:WP-040',
    AC3: 'booking-suppression-fence',
    AC4: 'forward:WP-022',
    EX1: 'forward:WP-040',
  },
  'WP-041-X18': {
    AC1: 'version-drift-evidence-fence',
    EX1: 'version-drift-no-blind-retry',
  },
} as const;

export type FixtureRequirement = keyof typeof clauseContracts;

interface RawFixture {
  readonly requirement: FixtureRequirement;
  readonly class: FixtureClass;
  readonly clauses: readonly string[];
  readonly contracts: readonly string[];
  readonly synthetic: true;
  readonly whatBugThisCatches: string;
}

export function loadFixture(
  requirement: FixtureRequirement,
  fixtureClass: FixtureClass,
): RawFixture {
  const path = fileURLToPath(
    new URL(`../../fixtures/${requirement}.${fixtureClass}.json`, import.meta.url),
  );
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SchedulingRecoveryContractError('fixture must be an object');
  }
  const record = parsed as Record<string, unknown>;
  assertExactKeys(
    record,
    ['requirement', 'class', 'clauses', 'contracts', 'synthetic', 'whatBugThisCatches'],
    'WP-041 fixture',
  );
  if (
    record.requirement !== requirement ||
    record.class !== fixtureClass ||
    record.synthetic !== true
  ) {
    throw new SchedulingRecoveryContractError('fixture identity/class/synthetic marker mismatch');
  }
  if (!Array.isArray(record.clauses) || !record.clauses.every((item) => typeof item === 'string')) {
    throw new SchedulingRecoveryContractError('fixture clauses must be strings');
  }
  const expected = Object.keys(clauseContracts[requirement]).sort();
  const actual = [...record.clauses].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new SchedulingRecoveryContractError(
      `fixture clause coverage mismatch for ${requirement}`,
    );
  }
  if (
    !Array.isArray(record.contracts) ||
    !record.contracts.every((item) => typeof item === 'string')
  ) {
    throw new SchedulingRecoveryContractError('fixture contracts must be strings');
  }
  if (typeof record.whatBugThisCatches !== 'string' || record.whatBugThisCatches.length < 12) {
    throw new SchedulingRecoveryContractError('fixture must describe the bug it catches');
  }
  return record as unknown as RawFixture;
}

export function fixtureDisposition(requirement: FixtureRequirement, clause: string): string {
  const disposition = (clauseContracts[requirement] as Readonly<Record<string, string>>)[clause];
  if (disposition === undefined) {
    throw new SchedulingRecoveryContractError(`unknown fixture clause ${requirement} ${clause}`);
  }
  return disposition;
}

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  inheritedObligationsToDischarge,
  telehealthDispositionLedger,
  telehealthForwardObligations,
  validateDispositionLedger,
} from './acceptance-dispositions.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));

type ClauseCounts = Record<string, { ac: number; ex: number }>;

interface CanonicalRequirement {
  readonly canonical_id?: string;
  readonly id?: string;
  readonly acceptance_criteria?: readonly unknown[];
  readonly exceptions?: readonly unknown[];
}

/**
 * The private canonical requirements document is not published with the repo.
 * The tracked fixture carries only the REQ-TELE clause counts, so the ledger is
 * always checked; a checkout that has the private document also checks the
 * fixture against it.
 */
const trackedCountsPath = `${root}modules/telehealth/fixtures/req-tele-clause-counts.json`;
const privateCanonicalPath = `${root}docs/requirements/canonical-requirements.json`;

function trackedTeleCounts(): ClauseCounts {
  const data = JSON.parse(readFileSync(trackedCountsPath, 'utf8')) as { counts: ClauseCounts };
  return data.counts;
}

function privateCanonicalTeleCounts(): ClauseCounts {
  const data = JSON.parse(readFileSync(privateCanonicalPath, 'utf8')) as unknown;
  const items: CanonicalRequirement[] = Array.isArray(data)
    ? (data as CanonicalRequirement[])
    : Object.values(
        ((data as { requirements?: unknown }).requirements ?? data) as Record<
          string,
          CanonicalRequirement
        >,
      );
  const counts: ClauseCounts = {};
  for (const item of items) {
    const id = item.canonical_id ?? item.id ?? '';
    if (id.startsWith('REQ-TELE-')) {
      counts[id] = { ac: item.acceptance_criteria?.length ?? 0, ex: item.exceptions?.length ?? 0 };
    }
  }
  return counts;
}
describe('WP-048 AC/EX disposition ledger (ADR-ADJ-014, prep section 10)', () => {
  const counts = trackedTeleCounts();

  it.skipIf(!existsSync(privateCanonicalPath))(
    'tracked clause counts equal the private canonical document (only where a checkout has it)',
    () => {
      expect(trackedTeleCounts()).toEqual(privateCanonicalTeleCounts());
    },
  );

  it('covers exactly the 13 canonical REQ-TELE requirements: 62 AC + 34 EX = 96 clauses', () => {
    expect(Object.keys(counts)).toHaveLength(13);
    const ac = Object.values(counts).reduce((sum, c) => sum + c.ac, 0);
    const ex = Object.values(counts).reduce((sum, c) => sum + c.ex, 0);
    expect([ac, ex]).toEqual([62, 34]);
    expect(telehealthDispositionLedger).toHaveLength(96);
  });

  it('validates: one row per clause, allowed disposition, owner, gate, resolvable forwards', () => {
    const check = validateDispositionLedger(counts);
    expect(check.problems).toEqual([]);
    expect(check.ok).toBe(true);
  });

  it('never closes a whole forward and never forwards without a named FWD row', () => {
    for (const row of telehealthDispositionLedger) {
      if (row.prep === 'FORWARD-WHOLE') expect(row.adr).toBe('forwarded');
      if (row.adr === 'forwarded') expect(row.forwards.length).toBeGreaterThan(0);
    }
  });

  it('cites the registered WP-011 capture forward wherever capture composition is involved (repair-1 Q2)', () => {
    const wp011Rows = telehealthDispositionLedger.filter(
      (row) => row.prep !== 'ENCODE' && /WP-011(?! policy)/.test(row.owners),
    );
    expect(wp011Rows.length).toBeGreaterThan(0);
    for (const row of wp011Rows)
      expect(row.forwards).toContain('FWD-LOC-011-TELEHEALTH-CAPTURE-API');
  });

  it('cites the interpretation forward on every permitted-path clause (repair-2 register)', () => {
    for (const key of ['REQ-TELE-001:AC3', 'REQ-TELE-003:AC2', 'REQ-TELE-013:AC4']) {
      const row = telehealthDispositionLedger.find((r) => `${r.requirement}:${r.clause}` === key);
      expect(row?.forwards).toContain('FWD-POL-011-TELEHEALTH-INTERPRETATION');
    }
  });

  it('points every encoded half at executing tests and four-class fixtures that exist', () => {
    for (const row of telehealthDispositionLedger) {
      for (const evidence of row.evidence) {
        const path = evidence.startsWith('fixtures/')
          ? `${root}modules/telehealth/${evidence}`
          : `${root}modules/telehealth/src/${evidence}`;
        expect(existsSync(path), `${row.requirement}:${row.clause} -> ${evidence}`).toBe(true);
      }
    }
  });

  it('keeps the two integrator-registered forwards and the inherited licensure obligation distinct', () => {
    const registered = telehealthForwardObligations
      .filter((f) => f.registered)
      .map((f) => f.fwdId)
      .sort();
    expect(registered).toEqual([
      'FWD-LOC-011-TELEHEALTH-CAPTURE-API',
      'FWD-POL-011-TELEHEALTH-INTERPRETATION',
    ]);
    expect(inheritedObligationsToDischarge).toEqual(['FWD-SR-003-LICENSURE']);
    expect(new Set(telehealthForwardObligations.map((f) => f.fwdId)).size).toBe(
      telehealthForwardObligations.length,
    );
  });
});

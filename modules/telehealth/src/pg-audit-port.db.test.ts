import { randomUUID } from 'node:crypto';

import { tenantBindingSql } from '@practicehub/platform-core';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EventsTelehealthAuditPort } from './pg-audit-port.js';
import type { TelehealthAuditRecord } from './ports.js';
import { PgTelehealthStore } from './recovery.js';
import { canonicalHash } from './types.js';

/**
 * WP-048 carve-out audit on the real audit store. Runs as the restricted
 * application role (`practicehub_app`, NOBYPASSRLS). Applies no migration and
 * no seed: `audit_evidence.audit_event` comes from the prepared database. Every
 * write happens in a transaction that is rolled back, so the suite leaves no
 * audit row behind and can run any number of times.
 */
const NORTHWIND = 'northwind-synthetic';
const RIVERBEND = 'riverbend-synthetic';
const SEED_VISIT = 'visit-seed-telehealth-0001';
const config = {
  host: process.env['PRACTICEHUB_DB_HOST'] ?? '127.0.0.1',
  port: Number(process.env['PRACTICEHUB_DB_PORT'] ?? '55432'),
  database: 'practicehub',
  user: 'practicehub_app',
  password: 'practicehub_app_synthetic_local',
};
const run = randomUUID().slice(0, 8);
const actor = 'clinician-0001';
const visitId = `visit-audit-db-${run}`;
const now = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z');

function record(
  n: number,
  action: string,
  decision: 'allow' | 'deny',
  evidenceRefs: readonly string[],
): TelehealthAuditRecord {
  const body = {
    auditId: `audit-tele-db-${run}-${String(n)}`,
    tenantId: NORTHWIND,
    action,
    actorRef: actor,
    patientId: 'patient-seed-0001',
    visitId,
    decision,
    evidenceRefs,
    ruleVersions: [],
    actionAt: now,
    correlationRef: visitId,
    synthetic: true as const,
  };
  return { ...body, payloadHash: canonicalHash(body) };
}

const carveOut = [
  record(1, 'visit-emergency-guidance-invoked', 'allow', [
    'decision-0001',
    'evidence-emergency-0001',
  ]),
  record(2, 'emergency-action-direct-911', 'allow', [actor]),
  record(3, 'emergency-action-refused-prescribe', 'deny', [actor]),
  record(4, 'standard-care-refused-diagnose', 'deny', [actor, 'reason:state-emergency-only']),
];
const auditIds = carveOut.map((r) => r.auditId);

let app: Client;

async function rowsFor(client: Client): Promise<Array<Record<string, unknown>>> {
  const result = await client.query(
    `SELECT audit_id, stream, action, actor_ref, subject_ref, decision, reason, source_ref,
            chain_seq, prev_hash, entry_hash, detail, synthetic
       FROM audit_evidence.audit_event
      WHERE audit_id = ANY($1::text[])
      ORDER BY chain_seq`,
    [auditIds],
  );
  return result.rows as Array<Record<string, unknown>>;
}

beforeAll(async () => {
  app = new Client(config);
  await app.connect();
});

afterAll(async () => {
  await app.end();
});

describe('WP-048 carve-out audit lands in the hash-chained audit store (app role)', () => {
  it('writes one linked row per carve-out record, naming the invoker; another tenant sees none', async () => {
    await app.query('BEGIN');
    try {
      await app.query(tenantBindingSql(NORTHWIND));
      const port = new EventsTelehealthAuditPort(app);
      const receipts = [];
      for (const r of carveOut) receipts.push(await port.emit(r));

      const rows = await rowsFor(app);
      expect(rows.map((r) => [r['action'], r['decision'], r['actor_ref']])).toEqual([
        ['visit-emergency-guidance-invoked', 'allow', actor],
        ['emergency-action-direct-911', 'allow', actor],
        ['emergency-action-refused-prescribe', 'deny', actor],
        ['standard-care-refused-diagnose', 'deny', actor],
      ]);
      for (const [index, row] of rows.entries()) {
        expect(row['stream']).toBe('access');
        expect(row['reason']).toBe('treatment');
        expect(row['source_ref']).toBe('module:telehealth');
        expect(row['subject_ref']).toBe(`telehealth-visit:${visitId}`);
        expect(row['synthetic']).toBe(true);
        expect((row['detail'] as Record<string, string>)['payload_hash']).toBe(
          carveOut[index]?.payloadHash,
        );
        expect(receipts[index]?.receiptRef).toBe(`audit-entry:${String(row['entry_hash'])}`);
        // Each row links to the one before it on the tenant-day chain.
        if (index > 0) {
          expect(Number(row['chain_seq'])).toBe(Number(rows[index - 1]?.['chain_seq']) + 1);
          expect(row['prev_hash']).toBe(rows[index - 1]?.['entry_hash']);
        }
      }

      // Same transaction, other tenant's binding: row-level security hides every row.
      await app.query(tenantBindingSql(RIVERBEND));
      expect(await rowsFor(app)).toEqual([]);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('a rolled-back transaction leaves no audit row', async () => {
    await app.query('BEGIN');
    try {
      await app.query(tenantBindingSql(NORTHWIND));
      // Nothing from an earlier case may be committed, or the check below proves nothing.
      expect(await rowsFor(app)).toEqual([]);
      const port = new EventsTelehealthAuditPort(app);
      for (const r of carveOut) await port.emit(r);
      // Written and visible inside the transaction...
      expect(await rowsFor(app)).toHaveLength(carveOut.length);
    } finally {
      await app.query('ROLLBACK');
    }
    // ...and gone after ROLLBACK: the port writes on the caller's transaction only.
    await app.query('BEGIN');
    try {
      await app.query(tenantBindingSql(NORTHWIND));
      expect(await rowsFor(app)).toEqual([]);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('an audit write that fails after a visit change is undone together with it', async () => {
    const first = carveOut[0];
    if (first === undefined) throw new Error('fixture missing');
    const loadSeedVisit = async () => {
      await app.query('BEGIN');
      try {
        await app.query(tenantBindingSql(NORTHWIND));
        return await new PgTelehealthStore(app).loadVisit(NORTHWIND, SEED_VISIT);
      } finally {
        await app.query('ROLLBACK');
      }
    };
    const before = await loadSeedVisit();
    if (before === null)
      throw new Error('seed 032 must be applied (local:seed), never by this suite');

    await app.query('BEGIN');
    try {
      await app.query(tenantBindingSql(NORTHWIND));
      // The visit change and its audit share one executor, so one transaction.
      const changed = await new PgTelehealthStore(app).mutateVisit(
        NORTHWIND,
        SEED_VISIT,
        before.version,
        (visit) =>
          Promise.resolve({ ...visit, state: 'waiting-room' as const, version: visit.version + 1 }),
      );
      expect(changed).toMatchObject({ state: 'waiting-room', version: before.version + 1 });
      // The store refuses this record (the actor is prose, not a reference): the port throws.
      await expect(
        new EventsTelehealthAuditPort(app).emit({ ...first, actorRef: 'Dr. Jane Example' }),
      ).rejects.toThrow(/actorRef must be a reference/);
    } finally {
      // What a caller does when the audit cannot be written.
      await app.query('ROLLBACK');
    }

    expect(await loadSeedVisit()).toEqual(before);
    await app.query('BEGIN');
    try {
      await app.query(tenantBindingSql(NORTHWIND));
      expect(await rowsFor(app)).toEqual([]);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('the app role cannot write an audit row for another tenant', async () => {
    await app.query('BEGIN');
    try {
      await app.query(tenantBindingSql(RIVERBEND));
      const first = carveOut[0];
      if (first === undefined) throw new Error('fixture missing');
      // Row-level security WITH CHECK refuses the insert (insufficient_privilege), nothing else.
      await expect(new EventsTelehealthAuditPort(app).emit(first)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await app.query('ROLLBACK');
    }
    await app.query('BEGIN');
    try {
      await app.query(tenantBindingSql(RIVERBEND));
      expect(await rowsFor(app)).toEqual([]);
    } finally {
      await app.query('ROLLBACK');
    }
  });
});

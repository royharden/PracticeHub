import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { tenantBindingSql } from '@practicehub/platform-core';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { telehealthEventTypes } from './ports.js';
import {
  EventsTelehealthWorkItemPort,
  OutboxTelehealthEventPort,
  PgTelehealthStore,
} from './recovery.js';
import type { TelehealthVisit } from './types.js';

/**
 * WP-048 DB evidence. Applies ONLY this package's migration 0079 and seed 032;
 * every prerequisite schema (platform_core, events) must already exist — another
 * package's migration is never applied from here. Every app-role check runs in
 * a rolled-back transaction; the one committed race uses suite-owned rows that
 * are removed afterwards, and the schema is rolled back if it was absent before.
 * No location_capture row is written (repair-1 Q2): the before/after counts are
 * recorded and must match.
 */
const root = fileURLToPath(new URL('../../..', import.meta.url));
const NORTHWIND = 'northwind-synthetic';
const RIVERBEND = 'riverbend-synthetic';
const SEED_VISIT = 'visit-seed-telehealth-0001';
const config = {
  host: process.env['PRACTICEHUB_DB_HOST'] ?? '127.0.0.1',
  port: Number(process.env['PRACTICEHUB_DB_PORT'] ?? '55432'),
  database: 'practicehub',
};
const forward = () =>
  readFileSync(`${root}modules/telehealth/migrations/0079-telehealth.sql`, 'utf8');
const rollback = () =>
  readFileSync(`${root}modules/telehealth/migrations/0079-telehealth.rollback.sql`, 'utf8');
const seed = () => readFileSync(`${root}infra/postgres/seed/032-telehealth-seed.sql`, 'utf8');
const suffix = randomUUID();
const suiteVisitIds: string[] = [];

let owner: Client;
let app: Client;
let app2: Client;
let schemaExistedBefore = false;
let captureCountBefore: number | null = null;

async function captureCount(): Promise<number | null> {
  const exists = await owner.query(
    `SELECT to_regclass('platform_core.location_capture') IS NOT NULL AS present`,
  );
  if (exists.rows[0]?.['present'] !== true) return null;
  const counted = await owner.query(
    `SELECT count(*)::int AS n FROM platform_core.location_capture`,
  );
  return Number(counted.rows[0]?.['n']);
}

async function applyForward(): Promise<void> {
  await owner.query(forward());
  await owner.query(seed());
}

beforeAll(async () => {
  owner = new Client({ ...config, user: 'practicehub', password: 'practicehub_synthetic_local' });
  app = new Client({
    ...config,
    user: 'practicehub_app',
    password: 'practicehub_app_synthetic_local',
  });
  app2 = new Client({
    ...config,
    user: 'practicehub_app',
    password: 'practicehub_app_synthetic_local',
  });
  await owner.connect();
  const prerequisites = await owner.query(
    `SELECT to_regclass('platform_core.tenant') IS NOT NULL AS tenant,
            to_regclass('events.outbox') IS NOT NULL AS outbox,
            to_regclass('events.work_item') IS NOT NULL AS work_item`,
  );
  expect(
    prerequisites.rows[0],
    'prerequisite schemas come from local:up, never from this suite',
  ).toEqual({
    tenant: true,
    outbox: true,
    work_item: true,
  });
  schemaExistedBefore =
    (await owner.query(`SELECT to_regnamespace('telehealth') IS NOT NULL AS present`)).rows[0]?.[
      'present'
    ] === true;
  captureCountBefore = await captureCount();
  await applyForward();
  await app.connect();
  await app2.connect();
});

afterAll(async () => {
  try {
    if (owner !== undefined && suiteVisitIds.length > 0 && !schemaExistedBefore) {
      await owner.query(rollback());
    } else if (owner !== undefined && suiteVisitIds.length > 0) {
      await owner.query('BEGIN');
      await owner.query(tenantBindingSql(NORTHWIND));
      for (const table of [
        'visit_transition',
        'media_event',
        'media_session',
        'reconciliation',
        'modality_leg',
      ]) {
        await owner.query(`DELETE FROM telehealth.${table} WHERE visit_id = ANY($1)`, [
          suiteVisitIds,
        ]);
      }
      await owner.query(`DELETE FROM telehealth.visit WHERE visit_id = ANY($1)`, [suiteVisitIds]);
      await owner.query('COMMIT');
    } else if (owner !== undefined && !schemaExistedBefore) {
      await owner.query(rollback());
    }
  } finally {
    await app2?.end();
    await app?.end();
    await owner?.end();
  }
});

async function inTenant<T>(
  client: Client,
  tenantId: string,
  operation: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(tenantBindingSql(tenantId));
    return await operation();
  } finally {
    await client.query('ROLLBACK');
  }
}

function visitRow(visitId: string, overrides: Partial<TelehealthVisit> = {}): TelehealthVisit {
  return {
    tenantId: NORTHWIND,
    patientId: 'patient-seed-0001',
    visitId,
    appointmentId: `appt-${visitId}`,
    providerId: 'provider-nv-0001',
    providerState: 'NV',
    serviceId: 'svc-telehealth-general',
    prescribingRequested: false,
    appointmentVersion: 1,
    schedulingSourceVersion: 1,
    locationReconfirmationRequired: false,
    state: 'planned',
    modality: 'none',
    mediaGeneration: 0,
    latestDecisionId: null,
    latestDecisionHash: null,
    dispositionRef: null,
    legStartedAt: null,
    legAgreementRef: null,
    legApprovalRef: null,
    legContactRef: null,
    version: 1,
    synthetic: true,
    ...overrides,
  };
}

const hex = (character: string) => character.repeat(64);

async function insertDecision(
  client: Client,
  visitId: string,
  decisionId: string,
  outcome: 'permitted' | 'blocked-location-unknown',
): Promise<void> {
  const permitted = outcome === 'permitted';
  await client.query(
    `INSERT INTO telehealth.visit_decision (tenant_id, decision_id, visit_id, trigger, outcome, reasons, provider_id,
       service_id, prescribing_requested, provider_state, patient_state, booking_state, policy_as_of_date, action_at,
       valid_through, current_resolution, booking_resolution, combined_obligations, accepted_capture_ids,
       rejected_evidence, licensure, consent, policy_interpretation_refs, override_ref, input_hash, decision_hash, synthetic)
     VALUES ($1, $2, $3, 'visit-start', $4, '[]'::jsonb, 'provider-nv-0001', 'svc-telehealth-general', false, 'NV',
       $5, NULL, DATE '2026-03-02', now(), now() + interval '15 minutes', '{}'::jsonb, NULL, '[]'::jsonb, '[]'::jsonb,
       '[]'::jsonb, $6::jsonb, $6::jsonb, '[]'::jsonb, NULL, $7, $8, true)`,
    [
      NORTHWIND,
      decisionId,
      visitId,
      outcome,
      permitted ? 'NV' : null,
      permitted ? '{}' : null,
      hex('a'),
      hex(permitted ? 'b' : 'c'),
    ],
  );
}

describe('WP-048 migration 0079: forward, rollback, forward', () => {
  it('rolls back only the telehealth schema and re-applies cleanly with FORCE RLS on all eight tables', async () => {
    const foreign = await owner.query(
      `SELECT count(*)::int AS n FROM telehealth.visit WHERE visit_id <> $1`,
      [SEED_VISIT],
    );
    if (Number(foreign.rows[0]?.['n']) > 0) {
      throw new Error(
        'REFUSE_ROLLBACK_CYCLE: telehealth.visit holds rows this suite did not create',
      );
    }
    await owner.query(rollback());
    const gone = await owner.query(
      `SELECT to_regnamespace('telehealth') IS NULL AS dropped, to_regclass('events.outbox') IS NOT NULL AS events_kept,
              to_regclass('platform_core.tenant') IS NOT NULL AS core_kept`,
    );
    expect(gone.rows[0]).toEqual({ dropped: true, events_kept: true, core_kept: true });
    await applyForward();
    const tables = await owner.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'telehealth' AND c.relkind = 'r' ORDER BY c.relname`,
    );
    expect(tables.rows).toEqual(
      [
        'emergency_guidance',
        'media_event',
        'media_session',
        'modality_leg',
        'reconciliation',
        'visit',
        'visit_decision',
        'visit_transition',
      ].map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })),
    );
    // Idempotent re-apply.
    await applyForward();
  });
});

describe('WP-048 tenant isolation and grants (NOBYPASSRLS app role)', () => {
  it('reads the seeded visit only under its own tenant binding', async () => {
    const own = await inTenant(app, NORTHWIND, () =>
      app.query(`SELECT visit_id FROM telehealth.visit WHERE visit_id = $1`, [SEED_VISIT]),
    );
    expect(own.rows).toEqual([{ visit_id: SEED_VISIT }]);
    const other = await inTenant(app, RIVERBEND, () =>
      app.query(`SELECT visit_id FROM telehealth.visit`),
    );
    expect(other.rows).toEqual([]);
    await app.query('BEGIN');
    try {
      const unbound = await app.query(`SELECT visit_id FROM telehealth.visit`);
      expect(unbound.rows).toEqual([]);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('refuses a cross-tenant write under WITH CHECK', async () => {
    await expect(
      inTenant(app, RIVERBEND, () =>
        new PgTelehealthStore(app).insertVisit(visitRow(`visit-cross-${suffix}`)),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('keeps decisions, transitions, evidence, legs and guidance append-only, and never deletes a visit', async () => {
    for (const sql of [
      `UPDATE telehealth.visit_transition SET cause = 'x'`,
      `DELETE FROM telehealth.visit_decision`,
      `UPDATE telehealth.media_event SET late = true`,
      `DELETE FROM telehealth.modality_leg`,
      `UPDATE telehealth.emergency_guidance SET actor_ref = 'x'`,
      `DELETE FROM telehealth.visit`,
      `DELETE FROM telehealth.media_session`,
    ]) {
      await expect(
        inTenant(app, NORTHWIND, () => app.query(sql)),
        sql,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });
});

describe('WP-048 row guards and deferred invariants', () => {
  it('refuses an illegal transition, a version jump and a provider swap outside the licensed reroute', async () => {
    const attempts: [string, string][] = [
      [
        `UPDATE telehealth.visit SET state = 'completed', disposition_ref = 'd', row_version = row_version + 1 WHERE visit_id = $1`,
        'illegal_visit_transition',
      ],
      [
        `UPDATE telehealth.visit SET state = 'waiting-room', row_version = row_version + 2 WHERE visit_id = $1`,
        'visit_row_version_must_advance_by_one',
      ],
      [
        `UPDATE telehealth.visit SET provider_id = 'provider-il-0002', row_version = row_version + 1 WHERE visit_id = $1`,
        'provider_or_appointment_change_only_on_licensed_reroute',
      ],
      [
        `UPDATE telehealth.visit SET patient_id = 'patient-seed-0002', row_version = row_version + 1 WHERE visit_id = $1`,
        'visit_identity_is_immutable',
      ],
    ];
    for (const [sql, message] of attempts) {
      await expect(
        inTenant(app, NORTHWIND, () => app.query(sql, [SEED_VISIT])),
        message,
      ).rejects.toMatchObject({
        code: '23514',
        message: expect.stringContaining(message) as unknown as string,
      });
    }
  });

  it('refuses live standard care without a bound permitted decision at commit time', async () => {
    await expect(
      inTenant(app, NORTHWIND, async () => {
        await app.query(
          `UPDATE telehealth.visit SET state = 'ready', row_version = row_version + 1 WHERE visit_id = $1`,
          [SEED_VISIT],
        );
        await app.query(
          `UPDATE telehealth.visit SET state = 'in-progress-phone', modality = 'phone', row_version = row_version + 1 WHERE visit_id = $1`,
          [SEED_VISIT],
        );
        await app.query('SET CONSTRAINTS ALL IMMEDIATE');
      }),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringContaining(
        'standard_care_requires_bound_permitted_decision',
      ) as unknown as string,
    });
  });

  it('refuses live video without an active media generation even with a permitted decision', async () => {
    await expect(
      inTenant(app, NORTHWIND, async () => {
        await insertDecision(app, SEED_VISIT, `decision-video-${suffix.slice(0, 8)}`, 'permitted');
        await app.query(
          `UPDATE telehealth.visit SET state = 'ready', row_version = row_version + 1 WHERE visit_id = $1`,
          [SEED_VISIT],
        );
        await app.query(
          `UPDATE telehealth.visit SET state = 'in-progress-video', modality = 'video', media_generation = 1,
             latest_decision_id = $2, latest_decision_hash = $3, row_version = row_version + 1 WHERE visit_id = $1`,
          [SEED_VISIT, `decision-video-${suffix.slice(0, 8)}`, hex('b')],
        );
        await app.query('SET CONSTRAINTS ALL IMMEDIATE');
      }),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringContaining(
        'video_care_requires_active_generation',
      ) as unknown as string,
    });
  });

  it('records emergency guidance only against a blocked decision', async () => {
    const guidance = (decisionId: string) =>
      app.query(
        `INSERT INTO telehealth.emergency_guidance (tenant_id, guidance_id, visit_id, provider_id, patient_id, service_id,
           blocked_decision_id, reason_category, reason_evidence_ref, actions, actor_ref, started_at, safety_work_item_ref,
           compliance_work_item_ref, repeated_use_flagged, synthetic)
         VALUES ($1, $2, $3, 'provider-nv-0001', 'patient-seed-0001', 'svc-telehealth-general', $4,
           'patient-reported-emergency', 'evidence:emergency-1', '["direct-911"]'::jsonb, 'clinician-0001', now(),
           'wi-safety', 'wi-compliance', false, true)`,
        [NORTHWIND, `guidance-${decisionId}`, SEED_VISIT, decisionId],
      );
    await inTenant(app, NORTHWIND, async () => {
      await insertDecision(app, SEED_VISIT, 'decision-blocked-db', 'blocked-location-unknown');
      await guidance('decision-blocked-db');
      const stored = await app.query(
        `SELECT count(*)::int AS n FROM telehealth.emergency_guidance WHERE visit_id = $1`,
        [SEED_VISIT],
      );
      expect(Number(stored.rows[0]?.['n'])).toBeGreaterThanOrEqual(1);
    });
    await expect(
      inTenant(app, NORTHWIND, async () => {
        await insertDecision(app, SEED_VISIT, 'decision-permitted-db', 'permitted');
        await guidance('decision-permitted-db');
      }),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringContaining(
        'emergency_guidance_requires_blocked_decision',
      ) as unknown as string,
    });
  });

  it('keeps media intent immutable, forbids reviving a rejected generation, and never stores late evidence as advancing', async () => {
    const intent = (client: Client) =>
      client.query(
        `INSERT INTO telehealth.media_session (tenant_id, visit_id, generation, media_session_id, operation, idempotency_key,
           input_hash, authority_epoch, capability_version, adapter_contract_id, adapter_mode, state, provider_session_ref,
           provider_receipt_ref, requested_at, synthetic)
         VALUES ($1, $2, 1, 'media-seed-g1', 'create-session', 'key-db-media', $3, 1, 1, 'rail006-video-port/v1',
           'synthetic', 'rejected', NULL, NULL, now(), true)`,
        [NORTHWIND, SEED_VISIT, hex('d')],
      );
    await expect(
      inTenant(app, NORTHWIND, async () => {
        await intent(app);
        await app.query(
          `UPDATE telehealth.media_session SET state = 'active' WHERE visit_id = $1`,
          [SEED_VISIT],
        );
      }),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringContaining('illegal_media_session_transition') as unknown as string,
    });
    await expect(
      inTenant(app, NORTHWIND, async () => {
        await intent(app);
        await app.query(`UPDATE telehealth.media_session SET input_hash = $2 WHERE visit_id = $1`, [
          SEED_VISIT,
          hex('e'),
        ]);
      }),
    ).rejects.toMatchObject({
      code: '23514',
      message: expect.stringContaining('media_session_intent_is_immutable') as unknown as string,
    });
    await expect(
      inTenant(app, NORTHWIND, async () => {
        await intent(app);
        await new PgTelehealthStore(app).appendMediaEvidence({
          tenantId: NORTHWIND,
          providerEventId: 'pev-db-late',
          visitId: SEED_VISIT,
          generation: 1,
          mediaSessionId: 'media-seed-g1',
          kind: 'dropped',
          providerEventVersion: 1,
          occurredAt: '2026-03-02T15:05:00Z',
          recordedAt: '2026-03-02T15:09:00Z',
          receiptRef: 'receipt-db-late',
          payloadHash: hex('f'),
          late: true,
          advanced: true,
          synthetic: true,
        });
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('stores a duplicate provider event once and refuses a changed payload under the same id', async () => {
    await inTenant(app, NORTHWIND, async () => {
      await app.query(
        `INSERT INTO telehealth.media_session (tenant_id, visit_id, generation, media_session_id, operation, idempotency_key,
           input_hash, authority_epoch, capability_version, adapter_contract_id, adapter_mode, state, provider_session_ref,
           provider_receipt_ref, requested_at, synthetic)
         VALUES ($1, $2, 1, 'media-seed-g1', 'create-session', 'key-db-dup', $3, 1, 1, 'rail006-video-port/v1',
           'synthetic', 'active', 'session-ref', 'receipt-ref', now(), true)`,
        [NORTHWIND, SEED_VISIT, hex('d')],
      );
      const store = new PgTelehealthStore(app);
      const event = {
        tenantId: NORTHWIND,
        providerEventId: 'pev-db-dup',
        visitId: SEED_VISIT,
        generation: 1,
        mediaSessionId: 'media-seed-g1',
        kind: 'joined' as const,
        providerEventVersion: 1,
        occurredAt: '2026-03-02T15:05:00Z',
        recordedAt: '2026-03-02T15:05:00Z',
        receiptRef: 'receipt-db-dup',
        payloadHash: hex('1'),
        late: false,
        advanced: false,
        synthetic: true as const,
      };
      expect(await store.appendMediaEvidence(event)).toBe('inserted');
      expect(await store.appendMediaEvidence(event)).toBe('duplicate');
      await expect(
        store.appendMediaEvidence({ ...event, payloadHash: hex('2') }),
      ).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' });
    });
  });
});

describe('WP-048 concurrency and store round-trip', () => {
  it('serializes two app clients on the visit lock: the loser sees STALE_VERSION, never a lost update', async () => {
    const visitId = `visit-race-${suffix}`;
    suiteVisitIds.push(visitId);
    await app.query('BEGIN');
    await app.query(tenantBindingSql(NORTHWIND));
    await new PgTelehealthStore(app).insertVisit(visitRow(visitId));
    await app.query('COMMIT');

    const advance = (visit: TelehealthVisit) =>
      Promise.resolve({ ...visit, state: 'waiting-room' as const, version: visit.version + 1 });
    await app.query('BEGIN');
    await app.query(tenantBindingSql(NORTHWIND));
    await app2.query('BEGIN');
    await app2.query(tenantBindingSql(NORTHWIND));
    const winner = await new PgTelehealthStore(app).mutateVisit(NORTHWIND, visitId, 1, advance);
    const loser = new PgTelehealthStore(app2).mutateVisit(NORTHWIND, visitId, 1, advance);
    await app.query('COMMIT');
    await expect(loser).rejects.toMatchObject({ code: 'STALE_VERSION' });
    await app2.query('ROLLBACK');
    expect(winner.version).toBe(2);
    const stored = await inTenant(app, NORTHWIND, () =>
      new PgTelehealthStore(app).loadVisit(NORTHWIND, visitId),
    );
    expect(stored).toMatchObject({ state: 'waiting-room', version: 2 });
  });

  it('round-trips a visit through the store under RLS', async () => {
    const visitId = `visit-roundtrip-${suffix}`;
    await inTenant(app, NORTHWIND, async () => {
      const store = new PgTelehealthStore(app);
      await store.insertVisit(visitRow(visitId));
      expect(await store.loadVisit(NORTHWIND, visitId)).toEqual(visitRow(visitId));
      expect(await store.listPendingMediaReconciliation(NORTHWIND)).not.toContain(visitId);
    });
  });
});

describe('WP-048 real WP-022 WorkItems and WP-021 outbox in the caller transaction', () => {
  it('opens and assigns a real WorkItem; a replay is already-applied', async () => {
    const workItemId = `wi-telehealth-db-${suffix.slice(0, 8)}`;
    const request = {
      tenantId: NORTHWIND,
      workItemId,
      type: 'policy-manual-review' as const,
      ownerRef: 'queue-compliance',
      subjectRef: `telehealth-visit:${SEED_VISIT}`,
      visitId: SEED_VISIT,
      appointmentId: 'appt-seed-telehealth-0001',
      reasonRef: 'reason:policy-interpretation-absent',
      risk: 'elevated' as const,
      deadlinePolicyRef: null,
      responseDueAt: '2026-03-03T15:00:00Z',
      idempotencyKey: `telehealth:wi:${workItemId}`,
      inputHash: hex('a'),
      occurredAt: '2026-03-02T15:00:00Z',
    };
    const result = await inTenant(app, NORTHWIND, async () => {
      const port = new EventsTelehealthWorkItemPort(app);
      const opened = await port.open(request);
      const replay = await port.open(request);
      const projection = await app.query(
        `SELECT origin, purpose, owner_ref FROM events.work_item WHERE work_item_id = $1`,
        [workItemId],
      );
      return { opened: opened.status, replay: replay.status, projection: projection.rows[0] };
    });
    expect(result).toEqual({
      opened: 'accepted',
      replay: 'already-applied',
      projection: {
        origin: 'authority-review',
        purpose: 'telehealth:policy-manual-review',
        owner_ref: 'queue-compliance',
      },
    });
  });

  it('enqueues a ref-only telehealth event on the real outbox', async () => {
    const type = telehealthEventTypes[0];
    const row = await inTenant(app, NORTHWIND, async () => {
      await new OutboxTelehealthEventPort(app).enqueue({
        eventId: 'unused-by-binding',
        tenantId: NORTHWIND,
        type,
        visitId: SEED_VISIT,
        aggregateVersion: 1,
        occurredAt: '2026-03-02T15:00:00Z',
        recordedAt: '2026-03-02T15:00:00Z',
        authorityEpoch: 1,
        idempotencyKey: `telehealth:event:${suffix}`,
        payload: { decisionRef: 'decision-seed-1' },
        payloadHash: hex('a'),
        synthetic: true,
      });
      const stored = await app.query(
        `SELECT type, aggregate_type, aggregate_id, source_module, data_classification, retention_class, synthetic
           FROM events.outbox WHERE idempotency_key = $1`,
        [`telehealth:event:${suffix}`],
      );
      return stored.rows;
    });
    expect(row).toEqual([
      {
        type,
        aggregate_type: 'telehealth-visit',
        aggregate_id: SEED_VISIT,
        source_module: 'telehealth',
        data_classification: 'none',
        retention_class: 'clinical-operations',
        synthetic: true,
      },
    ]);
  });
});

describe('WP-048 leaves WP-011 capture state untouched (repair-1 Q2)', () => {
  it('writes no location_capture row: the before and after counts match', async () => {
    expect(await captureCount()).toBe(captureCountBefore);
  });
});

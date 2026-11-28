import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { extractRlsMigrationSection, renderRlsMigrationSection } from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { telehealthRlsSpecs, TelehealthRecovery } from './recovery.js';
import { createTelehealthHarness, NORTHWIND, PATIENT } from './testing/recording-ports.js';
import { visitTransitions, type VisitState } from './types.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const migration = readFileSync(`${root}modules/telehealth/migrations/0079-telehealth.sql`, 'utf8');
const rollback = readFileSync(
  `${root}modules/telehealth/migrations/0079-telehealth.rollback.sql`,
  'utf8',
);
const seed = readFileSync(`${root}infra/postgres/seed/032-telehealth-seed.sql`, 'utf8');

describe('0079 telehealth migration drift', () => {
  it('embeds the exact generated tenant-RLS section and coverage guard', () => {
    expect(extractRlsMigrationSection(migration)).toBe(
      renderRlsMigrationSection('telehealth', telehealthRlsSpecs, telehealthRlsSpecs),
    );
  });

  it('encodes exactly the TypeScript visit state machine in SQL', () => {
    const body = migration.slice(
      migration.indexOf('CREATE OR REPLACE FUNCTION telehealth.visit_transition_allowed'),
      migration.indexOf('$allowed$;'),
    );
    const sqlPairs = new Set(
      [...body.matchAll(/\('([a-z-]+)', '([a-z-]+)'\)/g)].map((m) => `${m[1]}>${m[2]}`),
    );
    const tsPairs = new Set(
      (Object.entries(visitTransitions) as [VisitState, readonly VisitState[]][]).flatMap(
        ([from, tos]) => tos.filter((to) => to !== from).map((to) => `${from}>${to}`),
      ),
    );
    expect([...sqlPairs].sort()).toEqual([...tsPairs].sort());
  });

  it('makes decisions, transitions, media events, legs and carve-out records append-only', () => {
    expect(migration).toMatch(
      /REVOKE UPDATE, DELETE ON telehealth\.visit_decision, telehealth\.visit_transition, telehealth\.media_event,\s+telehealth\.modality_leg, telehealth\.emergency_guidance FROM module_telehealth;/,
    );
    expect(migration).toContain(
      'REVOKE DELETE ON telehealth.visit, telehealth.media_session, telehealth.reconciliation FROM module_telehealth;',
    );
    expect(migration).not.toMatch(/GRANT[^;]*platform_core/);
  });

  it('rollback drops every table it created and only the telehealth schema', () => {
    const created = [...migration.matchAll(/CREATE TABLE IF NOT EXISTS telehealth\.([a-z_]+)/g)]
      .map((m) => m[1])
      .sort();
    const dropped = [...rollback.matchAll(/DROP TABLE IF EXISTS telehealth\.([a-z_]+)/g)]
      .map((m) => m[1])
      .sort();
    expect(dropped).toEqual(created);
    expect(created).toHaveLength(telehealthRlsSpecs.length);
    expect(rollback).not.toMatch(/DROP (TABLE|SCHEMA) IF EXISTS (?!telehealth)/);
  });

  it('seeds only synthetic Northwind rows with no raw contact or narrative data', () => {
    expect(seed).toContain("'northwind-synthetic'");
    expect(seed).not.toContain('riverbend');
    expect(seed).toMatch(/, true\)\s*ON CONFLICT \(tenant_id, visit_id\) DO NOTHING;/);
    expect(seed).not.toMatch(/\d{7,}/);
  });
});

describe('restart recovery (RAIL-006 X-02, prep 7 step 7)', () => {
  it('reconciles every unreceipted intent by effect identity and never resends', async () => {
    const h = createTelehealthHarness();
    for (const visitNumber of [1, 2]) {
      const { visit } = await h.plan(visitNumber);
      await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
      h.video.arm('die-after-effect');
      await expect(
        h.gated.startVideo({
          tenantId: NORTHWIND,
          visitId: visit.visitId,
          idempotencyKey: `key-crash-${visitNumber}`,
          authorityEpoch: 1,
          capabilityVersion: 1,
          actorRef: 'clinician-0001',
          patientAgreementRef: 'agreement-video-0001',
        }),
      ).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' });
    }
    const effectsBefore = h.video.effectCalls.length;
    const recovery = new TelehealthRecovery(h.store, h.workflow);
    const recovered = await recovery.recoverAfterRestart(NORTHWIND, 'operator-0001');
    expect(recovered.map((r) => [r.visitId, r.results])).toEqual([
      ['visit-0001', [{ generation: 1, result: 'landed' }]],
      ['visit-0002', [{ generation: 1, result: 'landed' }]],
    ]);
    expect(h.video.effectCalls.length).toBe(effectsBefore);
    expect(await h.store.listPendingMediaReconciliation(NORTHWIND)).toEqual([]);
    for (const visitId of ['visit-0001', 'visit-0002']) {
      expect((await h.workflow.load(NORTHWIND, visitId)).state).toBe('ready');
      expect((await h.store.listReconciliations(NORTHWIND, visitId)).map((r) => r.state)).toEqual([
        'resolved-landed',
      ]);
    }
  });

  it('an intent that never landed stays open with owned reconciliation work, still no resend', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
    // A crash BETWEEN the committed intent and the rail call: intent only.
    const current = await h.workflow.load(NORTHWIND, visit.visitId);
    const { session } = h.opener.intentFor({
      visit: current,
      generation: 1,
      operation: 'create-session',
      idempotencyKey: 'key-intent-only',
      authorityEpoch: 1,
      capabilityVersion: 1,
      actionAt: h.clock.now(),
    });
    await h.store.mutateVisit(NORTHWIND, visit.visitId, current.version, async (v, tx) => {
      await tx.recordMediaIntent(session);
      await tx.appendTransition({
        tenantId: NORTHWIND,
        visitId: visit.visitId,
        sequence: v.version + 1,
        fromState: v.state,
        toState: v.state,
        cause: 'media-intent-create-session',
        actorRef: 'clinician-0001',
        decisionId: null,
        evidenceRefs: [],
        occurredAt: h.clock.now(),
        synthetic: true,
      });
      return { ...v, version: v.version + 1 };
    });
    const recovered = await new TelehealthRecovery(h.store, h.workflow).recoverAfterRestart(
      NORTHWIND,
      'operator-0001',
    );
    expect(recovered).toEqual([
      { visitId: visit.visitId, results: [{ generation: 1, result: 'not-landed-yet' }] },
    ]);
    expect(h.video.effectCalls).toHaveLength(0);
    expect(h.workItems.ofType('media-reconciliation')).toHaveLength(1);
  });
});

import { randomBytes, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  applyReceiptAndSettle,
  claimIntent,
  loadIntentView,
  persistIntent,
  recordAttempt,
  setIntentState,
} from './store-v2.js';
import {
  attemptIdFor,
  railContracts,
  type ProviderResult,
  type SendIntent,
} from './v2-contract.js';

const host = process.env['PRACTICEHUB_DB_HOST'];
const port = Number(process.env['PRACTICEHUB_DB_PORT']);
if (
  !host ||
  !['127.0.0.1', '::1'].includes(host) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
)
  throw new Error('Explicit prepared loopback endpoint required');
const connect = (user: string, password: string) =>
  new Client({ host, port, database: 'practicehub', user, password });
const owner = connect('practicehub', 'practicehub_synthetic_local');
const app = connect('practicehub_app', 'practicehub_app_synthetic_local');
const app2 = connect('practicehub_app', 'practicehub_app_synthetic_local');

const prefix = `db-v2-${randomUUID()}`;
const threadKey = `${prefix}-thread`;
const portalKey = `${prefix}-portal`;
const intentKey = `${prefix}-intent`;
const intentSequence = randomBytes(6).readUIntBE(0, 6) + 1;
const ownedThreads = new Set<string>();
const tenantId = 'northwind-synthetic';

beforeAll(async () => {
  await owner.connect();
  await app.connect();
  await app2.connect();
});

afterAll(async () => {
  await app2.end();
  await app.end();
  await owner.end();
});

async function cleanup(): Promise<void> {
  for (const thread of ownedThreads) {
    await owner.query(
      `DELETE FROM comms.send_intent WHERE tenant_id = $1 AND thread_id = $2 AND idempotency_key = $3`,
      [tenantId, thread, intentKey],
    );
    await owner.query('DELETE FROM comms.thread WHERE tenant_id = $1 AND thread_id = $2', [
      tenantId,
      thread,
    ]);
    ownedThreads.delete(thread);
  }
}

afterEach(async () => {
  await app.query('ROLLBACK').catch(() => undefined);
  await app2.query('ROLLBACK').catch(() => undefined);
  await cleanup();
});

async function begin(client: Client, tenant = tenantId): Promise<void> {
  await client.query('BEGIN');
  await client.query(`SELECT set_config('practicehub.tenant_id', $1, true)`, [tenant]);
}

async function seedThread(
  threadId = threadKey,
  channel = 'sms',
  personRef: string | null = 'person-db-v2',
): Promise<void> {
  await owner.query(
    `INSERT INTO comms.thread
       (tenant_id, thread_id, person_ref, work_item_ref, channel, purpose, owner_ref, escalated,
        status, synthetic, endpoint_ref, identity_posture, owning_address_ref, authority_epoch)
     VALUES ($1,$2,$3,'work-db-v2',$4,'treatment','guide-1',false,'open',true,
             'synthetic-phone:db-v2',$5,'synthetic-number:northwind-main',1)`,
    [tenantId, threadId, personRef, channel, personRef === null ? 'unmatched' : 'matched'],
  );
  ownedThreads.add(threadId);
}

function intent(overrides: Partial<SendIntent> = {}): SendIntent {
  return {
    tenantId,
    threadId: threadKey,
    messageId: `${prefix}-message`,
    intentSeq: intentSequence,
    idempotencyKey: intentKey,
    personRef: 'person-db-v2',
    endpointRef: 'synthetic-phone:db-v2',
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    payloadRef: 'payload:db-v2',
    templateRef: 'template:lab-ready',
    templateVersion: 'v1',
    owningAddressRef: 'synthetic-number:northwind-main',
    authorityEpoch: 1,
    requestedAt: '2026-09-12T14:00:00Z',
    expiresAt: null,
    ...overrides,
  };
}

function result(subject: SendIntent, effectState: ProviderResult['effectState']): ProviderResult {
  const attemptId = attemptIdFor(subject, 'RAIL-003', 1);
  return {
    providerClass: railContracts['RAIL-003'].providerClass,
    providerContractVersion: railContracts['RAIL-003'].contractVersion,
    railId: 'RAIL-003',
    attemptId,
    effectKey: `effect:${subject.idempotencyKey}`,
    receiptRef: null,
    status: effectState === 'landed' ? 'accepted' : 'uncertain',
    effectState,
    requiresReconciliation: effectState === 'unknown' || effectState === 'partial',
    retryAfterSeconds: null,
    synthetic: true,
  };
}

describe('prepared 0078 thread-v2 schema', () => {
  it('widens thread channels for v2 and marks a person-less v1 thread unmatched', async () => {
    await seedThread(portalKey, 'secure_portal');
    await expect(
      owner.query(
        `UPDATE comms.thread SET identity_posture = 'matched', person_ref = NULL
          WHERE tenant_id = $1 AND thread_id = $2`,
        [tenantId, portalKey],
      ),
    ).rejects.toThrow(/thread_match_v2/);
  });
});

describe('send intent persistence', () => {
  it('REQ-COMM-006 AC1: persists once; a replay is idempotent; a changed replay is refused', async () => {
    await seedThread();
    await begin(app);
    expect(await persistIntent(app, intent())).toEqual({ created: true, state: 'prepared' });
    expect(await persistIntent(app, intent())).toEqual({ created: false, state: 'prepared' });
    await expect(persistIntent(app, intent({ payloadRef: 'payload:changed' }))).rejects.toThrow(
      /changed intent/,
    );
    await app.query('ROLLBACK');
  });

  it('serializes two concurrent writers of the same intent to exactly one creation', async () => {
    await seedThread();
    await begin(app);
    await begin(app2);
    const first = await persistIntent(app, intent());
    const secondPromise = persistIntent(app2, intent());
    await app.query('COMMIT');
    const second = await secondPromise;
    await app2.query('COMMIT');
    expect([first.created, second.created].sort()).toEqual([false, true]);
  });

  it('claims an intent for exactly one of two concurrent runs (compare-and-set)', async () => {
    await seedThread();
    await begin(app);
    await persistIntent(app, intent());
    await app.query('COMMIT');
    await begin(app);
    await begin(app2);
    const key = { tenantId, idempotencyKey: intentKey };
    const first = await claimIntent(app, key);
    const secondPromise = claimIntent(app2, key);
    await app.query('COMMIT');
    const second = await secondPromise;
    await app2.query('COMMIT');
    expect([first, second].sort()).toEqual([false, true]);
    await begin(app);
    expect(await claimIntent(app, key)).toBe(false);
    await app.query('ROLLBACK');
  });

  it('keeps the intent payload immutable for the application role', async () => {
    await seedThread();
    await begin(app);
    await persistIntent(app, intent());
    await expect(
      app.query(
        `UPDATE comms.send_intent SET payload_ref = 'payload:x' WHERE idempotency_key = $1`,
        [intentKey],
      ),
    ).rejects.toThrow(/permission denied/);
    await app.query('ROLLBACK');
  });

  it('refuses illegal lifecycle moves and keeps landed terminal even below the application', async () => {
    await seedThread();
    await begin(app);
    await persistIntent(app, intent());
    await setIntentState(app, {
      tenantId,
      idempotencyKey: intentKey,
      state: 'attempting',
      reason: 'send',
    });
    await setIntentState(app, {
      tenantId,
      idempotencyKey: intentKey,
      state: 'landed',
      reason: 'ok',
    });
    await expect(
      setIntentState(app, {
        tenantId,
        idempotencyKey: intentKey,
        state: 'attempting',
        reason: 'again',
      }),
    ).rejects.toThrow(/illegal intent transition/);
    await app.query('COMMIT');
    await expect(
      owner.query(
        `UPDATE comms.send_intent SET state = 'attempting' WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenantId, intentKey],
      ),
    ).rejects.toThrow(/terminal/);
  });

  it('isolates tenants: Riverbend cannot read or write Northwind send intents', async () => {
    await seedThread();
    await begin(app);
    await persistIntent(app, intent());
    await app.query('COMMIT');
    await begin(app2, 'riverbend-synthetic');
    const seen = await app2.query(
      `SELECT count(*)::int AS n FROM comms.send_intent WHERE idempotency_key = $1`,
      [intentKey],
    );
    expect(seen.rows[0]?.['n']).toBe(0);
    await expect(
      persistIntent(app2, intent({ idempotencyKey: `${prefix}-refused` })),
    ).rejects.toThrow();
    await app2.query('ROLLBACK');
  });
});

describe('attempts and receipts', () => {
  it('REQ-COMM-006 AC3 / REQ-COMM-039 AC4: a late delivered receipt lands the intent and names unsent fallback', async () => {
    await seedThread();
    const subject = intent();
    await begin(app);
    await persistIntent(app, subject);
    await setIntentState(app, {
      tenantId,
      idempotencyKey: subject.idempotencyKey,
      state: 'attempting',
      reason: 'send',
    });
    const unknown = result(subject, 'unknown');
    expect(
      await recordAttempt(app, {
        intent: subject,
        result: unknown,
        occurredAt: '2026-09-12T14:00:00Z',
      }),
    ).toEqual({ created: true });
    expect(
      await recordAttempt(app, {
        intent: subject,
        result: unknown,
        occurredAt: '2026-09-12T14:00:00Z',
      }),
    ).toEqual({ created: false });
    await expect(
      recordAttempt(app, {
        intent: subject,
        result: { ...unknown, effectState: 'landed', requiresReconciliation: false },
        occurredAt: '2026-09-12T14:00:00Z',
      }),
    ).rejects.toThrow(/changed effect/);
    await setIntentState(app, {
      tenantId,
      idempotencyKey: subject.idempotencyKey,
      state: 'reconciling',
      reason: 'unknown',
    });
    const receipt = {
      tenantId,
      railId: 'RAIL-003' as const,
      receiptEventKey: `${prefix}-receipt-1`,
      attemptId: unknown.attemptId,
      effectKey: unknown.effectKey,
      outcome: 'delivered' as const,
      observedAt: '2026-09-12T14:05:00Z',
      providerSeq: 1,
      synthetic: true as const,
    };
    const view = await applyReceiptAndSettle(app, {
      intent: subject,
      receipt,
      plannedUnsentAttemptIds: [attemptIdFor(subject, 'RAIL-004', 1)],
    });
    expect(view).toMatchObject({
      state: 'landed',
      cancelAttemptIds: [attemptIdFor(subject, 'RAIL-004', 1)],
    });
    await applyReceiptAndSettle(app, { intent: subject, receipt, plannedUnsentAttemptIds: [] });
    await expect(
      applyReceiptAndSettle(app, {
        intent: subject,
        receipt: { ...receipt, outcome: 'failed' },
        plannedUnsentAttemptIds: [],
      }),
    ).rejects.toThrow(/changed payload/);
    await expect(
      applyReceiptAndSettle(app, {
        intent: subject,
        receipt: { ...receipt, receiptEventKey: `${prefix}-receipt-2`, effectKey: 'effect:other' },
        plannedUnsentAttemptIds: [],
      }),
    ).rejects.toThrow(/correlate/);
    const reloaded = await loadIntentView(app, { intent: subject, plannedUnsentAttemptIds: [] });
    expect(reloaded.state).toBe('landed');
    await app.query('ROLLBACK');
  });
});

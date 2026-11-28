import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const tenantId = 'northwind-synthetic';
let owner: Client | undefined;
const sql = (path: string): string => readFileSync(`${repoRoot}/${path}`, 'utf8');
const provisioning = [
  'infra/postgres/init/001-bootstrap.sql',
  'modules/platform-core/migrations/0001-tenancy.sql',
  'modules/events/migrations/0010-events.sql',
  'modules/events/migrations/0012-workitems.sql',
  'modules/comms/migrations/0018-thread.sql',
  'infra/postgres/init/002-seed.sql',
  'infra/postgres/seed/003-tenancy-seed.sql',
];
const forward = 'modules/comms/migrations/0078-thread-v2.sql';
const rollback = 'modules/comms/migrations/0078-thread-v2.rollback.sql';

// The disposable lane owner supplies a dedicated port and a freshly provisioned,
// UUID-named database with a matching custody comment. No prepared-target fallback.
beforeAll(async () => {
  const run = process.env['PRACTICEHUB_COMMS_DISPOSABLE_RUN'];
  const port = Number(process.env['PRACTICEHUB_COMMS_DISPOSABLE_PORT']);
  if (!run || !/^[0-9a-f]{32}$/.test(run) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Explicit disposable comms lane required');
  const database = `ph_comms_disposable_${run}`;
  const client = new Client({
    host: '127.0.0.1',
    port,
    database,
    user: 'practicehub',
    password: 'practicehub_synthetic_local',
  });
  await client.connect();
  owner = client;
  const custody = await client.query(
    `SELECT current_database() = $1 AND shobj_description(oid, 'pg_database') = $2
       AND to_regnamespace('comms') IS NULL AS owned FROM pg_database WHERE datname = current_database()`,
    [database, `practicehub:wp044:disposable:${run}`],
  );
  if (custody.rows[0]?.owned !== true) throw new Error('Disposable database custody mismatch');
  await client.query('BEGIN');
  for (const path of provisioning) await client.query(sql(path));
  await client.query(sql(forward));
});

beforeEach(async () => {
  if (!owner) throw new Error('Disposable client missing');
  await owner.query('SAVEPOINT migration_case');
});

afterEach(async () => {
  if (owner) await owner.query('ROLLBACK TO SAVEPOINT migration_case');
});

afterAll(async () => {
  if (owner) {
    try {
      await owner.query('ROLLBACK');
    } finally {
      await owner.end();
    }
  }
});

describe('0078 thread-v2 migration', () => {
  // One migration history: 0018 is journaled once and never re-run after 0078, so its
  // four-table coverage list stays as on main. 0078 carries the eight-table check itself.
  it('re-applies idempotently and rolls back then forward cleanly', async () => {
    if (!owner) throw new Error('Disposable client missing');
    await owner.query(sql(forward));
    await owner.query(sql(rollback));
    const gone = await owner.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'comms'
         AND tablename IN ('send_intent','send_attempt','provider_receipt','history_import_evidence')`,
    );
    expect(gone.rows[0]?.['n']).toBe(0);
    await owner.query(sql(rollback));
    await owner.query(sql(forward));
    const back = await owner.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'comms'
         AND tablename IN ('send_intent','send_attempt','provider_receipt','history_import_evidence')`,
    );
    expect(back.rows[0]?.['n']).toBe(4);
  });

  it('refuses rollback while a v2-only channel is present', async () => {
    if (!owner) throw new Error('Disposable client missing');
    await owner.query(
      `INSERT INTO comms.thread
         (tenant_id, thread_id, person_ref, work_item_ref, channel, purpose, owner_ref, escalated,
          status, synthetic, endpoint_ref, identity_posture, owning_address_ref, authority_epoch)
       VALUES ($1,'db-v2-portal','person-db-v2','work-db-v2','secure_portal','treatment','guide-1',
               false,'open',true,'synthetic-phone:db-v2','matched','synthetic-number:northwind-main',1)`,
      [tenantId],
    );
    await expect(owner.query(sql(rollback))).rejects.toThrow(/thread_channel_check/);
  });
});

import { describe, expect, it } from 'vitest';

import { createTenantTransactionRunner, type TenantPoolClient } from './tenant-transaction.js';

function roleRow(): Record<string, unknown> {
  return {
    current_role: 'practicehub_app',
    login_role: 'practicehub_app',
    row_security: 'on',
    current_super: false,
    current_bypass: false,
    current_create_role: false,
    current_create_db: false,
    current_replication: false,
    login_super: false,
    login_bypass: false,
    login_create_role: false,
    login_create_db: false,
    login_replication: false,
  };
}

function recordingPool(role = roleRow(), failures: readonly string[] = []) {
  const sql: string[] = [];
  const releases: Array<Error | undefined> = [];
  let acquired = 0;
  const client: TenantPoolClient = {
    async query(text) {
      sql.push(text);
      if (failures.includes(text)) throw new Error(`failed ${text}`);
      return { rows: text.startsWith('SELECT current_user') ? [role] : [] };
    },
    release(error) {
      releases.push(error);
    },
  };
  const pool = {
    async connect() {
      acquired += 1;
      return client;
    },
  };
  return { sql, releases, client, pool, acquired: () => acquired };
}

describe('tenant transaction recording-port contract (not live RLS proof)', () => {
  it('uses one acquired client, local binding before callback, commit then release', async () => {
    const r = recordingPool();
    const value = await createTenantTransactionRunner(r.pool).transaction(
      'tenant-a',
      async (exec) => {
        expect(exec).toBe(r.client);
        await exec.query('SELECT domain');
        return 42;
      },
    );
    expect(value).toBe(42);
    expect(r.acquired()).toBe(1);
    expect(
      r.sql.map((sql) => (sql.startsWith('SELECT current_user') ? 'ROLE CHECK' : sql)),
    ).toEqual([
      'BEGIN',
      'ROLE CHECK',
      "SET LOCAL practicehub.tenant_id = 'tenant-a';",
      'SELECT domain',
      'COMMIT',
    ]);
    expect(r.releases).toEqual([undefined]);
  });

  it.each(['', "tenant-a'; RESET ALL; --", 'UPPER', 'a b', 'a'.repeat(65)])(
    'rejects invalid tenant %s before connection acquisition',
    async (tenant) => {
      const r = recordingPool();
      await expect(
        createTenantTransactionRunner(r.pool).transaction(tenant, async () => 1),
      ).rejects.toThrow('Invalid tenant');
      expect(r.acquired()).toBe(0);
    },
  );

  it('rejects alternate configured role without connecting', () => {
    const r = recordingPool();
    expect(() => createTenantTransactionRunner(r.pool, 'postgres')).toThrow('practicehub_app');
    expect(r.acquired()).toBe(0);
  });

  it.each([
    ['current_role', 'postgres'],
    ['login_role', 'postgres'],
    ['row_security', 'off'],
    ['current_super', true],
    ['login_super', true],
    ['current_bypass', true],
    ['login_bypass', true],
    ['current_create_role', true],
    ['login_create_role', true],
    ['current_create_db', true],
    ['login_create_db', true],
    ['current_replication', true],
    ['login_replication', true],
    ['current_bypass', undefined],
  ])(
    'refuses unsafe role field %s before tenant binding or domain execution',
    async (key, value) => {
      const r = recordingPool({ ...roleRow(), [String(key)]: value });
      let ran = false;
      await expect(
        createTenantTransactionRunner(r.pool).transaction('tenant-a', async () => {
          ran = true;
        }),
      ).rejects.toThrow('restricted');
      expect(ran).toBe(false);
      expect(r.sql.at(-1)).toBe('ROLLBACK');
      expect(r.sql.some((sql) => sql.startsWith('SET LOCAL'))).toBe(false);
      expect(r.releases).toHaveLength(1);
    },
  );

  it('rolls back callback failure and preserves the original error', async () => {
    const r = recordingPool();
    const failure = new Error('domain refused');
    await expect(
      createTenantTransactionRunner(r.pool).transaction('tenant-a', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(r.sql.at(-1)).toBe('ROLLBACK');
    expect(r.sql).not.toContain('COMMIT');
    expect(r.releases).toEqual([undefined]);
  });

  it.each(['BEGIN', "SET LOCAL practicehub.tenant_id = 'tenant-a';", 'COMMIT'])(
    'releases exactly once after failure at %s',
    async (at) => {
      const r = recordingPool(roleRow(), [at]);
      await expect(
        createTenantTransactionRunner(r.pool).transaction('tenant-a', async () => 1),
      ).rejects.toThrow(`failed ${at}`);
      expect(r.releases).toHaveLength(1);
      if (at !== 'BEGIN') expect(r.sql.at(-1)).toBe('ROLLBACK');
      if (at === 'COMMIT' || at === 'BEGIN') expect(r.releases[0]).toBeInstanceOf(Error);
    },
  );

  it('retains domain and rollback errors and discards broken client', async () => {
    const r = recordingPool(roleRow(), ['ROLLBACK']);
    const failure = new Error('domain failed');
    const result = createTenantTransactionRunner(r.pool).transaction('tenant-a', async () => {
      throw failure;
    });
    await expect(result).rejects.toMatchObject({ errors: [failure, new Error('failed ROLLBACK')] });
    expect(r.releases[0]).toBeInstanceOf(Error);
    expect(r.releases).toHaveLength(1);
  });

  it('binds every invocation independently when the pool reuses a client', async () => {
    const r = recordingPool();
    const runner = createTenantTransactionRunner(r.pool);
    await runner.transaction('tenant-a', async () => 1);
    await runner.transaction('tenant-b', async () => 2);
    expect(r.sql.filter((sql) => sql.startsWith('SET LOCAL'))).toEqual([
      "SET LOCAL practicehub.tenant_id = 'tenant-a';",
      "SET LOCAL practicehub.tenant_id = 'tenant-b';",
    ]);
    expect(r.acquired()).toBe(2);
    expect(r.releases).toHaveLength(2);
  });
});

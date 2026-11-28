import { describe, expect, it } from 'vitest';

import { strictestSessionPolicy } from './authn.js';
import { createAuthSessionLoader, type AuthSessionLoaderOptions } from './auth-session-store.js';

function row(): Record<string, unknown> {
  return {
    tenant_id: 'tenant-a',
    session_id: 'session-a',
    person_id: 'person-a',
    principal: 'staff',
    staff_account_id: 'staff-a',
    device_id: 'device-a',
    assurance: 'aal2',
    status: 'active',
    created_at: new Date('2026-10-31T00:00:00Z'),
    last_activity_at: new Date('2026-10-31T01:00:00Z'),
    step_up_at: null,
    synthetic: true,
    device_status: 'active',
    device_person_id: 'person-a',
    staff_status: 'active',
    staff_person_id: 'person-a',
  };
}

function fixture() {
  let rows = [row()];
  let tenant: string | null = 'tenant-a';
  let now = '2026-10-31T01:01:00Z';
  let touchRowCount: number | null | undefined = 1;
  const queries: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
  const tenants: string[] = [];
  const options: AuthSessionLoaderOptions = {
    tenantForSession: () => tenant,
    now: () => now,
    async transaction(tenantId, operation) {
      tenants.push(tenantId);
      return operation({
        async query(sql, params) {
          queries.push({ sql, params });
          return sql.startsWith('UPDATE')
            ? { rows: [], ...(touchRowCount === undefined ? {} : { rowCount: touchRowCount }) }
            : { rows, rowCount: rows.length };
        },
      });
    },
  };
  return {
    options,
    queries,
    tenants,
    setRows(value: Array<Record<string, unknown>>) {
      rows = value;
    },
    setTenant(value: string | null) {
      tenant = value;
    },
    setNow(value: string) {
      now = value;
    },
    setTouchRowCount(value: number | null | undefined) {
      touchRowCount = value;
    },
    touches() {
      return queries.filter((query) => query.sql.startsWith('UPDATE'));
    },
  };
}

describe('identity session loader recording-port contract (not persistence proof)', () => {
  it('returns native AuthSession with parameterized tenant/session SELECT under trusted mapping', async () => {
    const f = fixture();
    const session = await createAuthSessionLoader(f.options)('session-a');
    expect(session).toMatchObject({
      sessionId: 'session-a',
      tenantId: 'tenant-a',
      personId: 'person-a',
      staffAccountId: 'staff-a',
      status: 'active',
      synthetic: true,
      assurance: 'aal2',
      lastActivityAt: '2026-10-31T01:00:00.000Z',
    });
    expect(session).not.toHaveProperty('stepUpAt');
    expect(f.tenants).toEqual(['tenant-a']);
    expect(f.queries[0]?.params).toEqual(['tenant-a', 'session-a']);
    expect(f.queries[0]?.sql).toContain('WHERE s.tenant_id = $1 AND s.session_id = $2');
    expect(f.queries[0]?.sql).toContain('d.tenant_id = s.tenant_id');
    expect(f.queries[0]?.sql).toContain('a.tenant_id = s.tenant_id');
  });

  it('never opens a transaction for an unknown session mapping', async () => {
    const f = fixture();
    f.setTenant(null);
    expect(await createAuthSessionLoader(f.options)('session-a')).toBeNull();
    expect(f.queries).toEqual([]);
    expect(f.tenants).toEqual([]);
  });

  it.each(['', "session-a' OR true --", 'a'.repeat(65)])(
    'refuses invalid session %s before mapping',
    async (id) => {
      const f = fixture();
      let mapped = false;
      const load = createAuthSessionLoader({
        ...f.options,
        tenantForSession() {
          mapped = true;
          return 'tenant-a';
        },
      });
      expect(await load(id)).toBeNull();
      expect(mapped).toBe(false);
      expect(f.tenants).toEqual([]);
    },
  );

  it('refuses malformed trusted tenant without a database lookup', async () => {
    const f = fixture();
    f.setTenant("tenant-a';RESET ALL");
    expect(await createAuthSessionLoader(f.options)('session-a')).toBeNull();
    expect(f.tenants).toEqual([]);
  });

  it.each([
    ['status', 'revoked'],
    ['status', 'locked'],
    ['status', 'expired'],
    ['tenant_id', 'tenant-b'],
    ['session_id', 'other'],
    ['device_status', 'revoked'],
    ['device_person_id', 'person-b'],
    ['staff_status', 'offboarded'],
    ['staff_status', 'suspended'],
    ['staff_person_id', 'person-b'],
    ['assurance', 'aal1'],
    ['assurance', 'unknown'],
    ['principal', 'unknown'],
    ['staff_account_id', null],
    ['person_id', ''],
    ['synthetic', 'true'],
    ['created_at', '2026-02-30T00:00:00Z'],
    ['last_activity_at', 'not-a-date'],
    ['last_activity_at', '2026-10-31T01:02:00Z'],
    ['created_at', '2026-10-31T01:00:01Z'],
    ['step_up_at', '2026-10-31T01:02:00Z'],
    ['step_up_at', '2026-10-30T00:00:00Z'],
  ])('refuses persisted invalid/inactive field %s=%s', async (key, value) => {
    const f = fixture();
    f.setRows([{ ...row(), [String(key)]: value }]);
    expect(await createAuthSessionLoader(f.options)('session-a')).toBeNull();
  });

  it('reloads session and device revocation on every call without caching', async () => {
    const f = fixture();
    const load = createAuthSessionLoader(f.options);
    expect(await load('session-a')).not.toBeNull();
    f.setRows([{ ...row(), status: 'revoked' }]);
    expect(await load('session-a')).toBeNull();
    f.setRows([{ ...row(), device_status: 'revoked' }]);
    expect(await load('session-a')).toBeNull();
    // One SELECT per call, plus the single activity write of the live call.
    expect(f.queries.filter((query) => query.sql.startsWith('SELECT'))).toHaveLength(3);
    expect(f.touches()).toHaveLength(1);
  });

  it('records activity once for a live session and returns the pre-request reading', async () => {
    const f = fixture();
    f.setNow('2026-10-31T01:04:00Z');
    const session = await createAuthSessionLoader(f.options)('session-a');
    expect(session?.lastActivityAt).toBe('2026-10-31T01:00:00.000Z');
    expect(f.touches()).toHaveLength(1);
    expect(f.touches()[0]?.params).toEqual(['tenant-a', 'session-a', '2026-10-31T01:04:00.000Z']);
    const sql = f.touches()[0]?.sql ?? '';
    expect(sql).toContain('GREATEST(last_activity_at, $3::timestamptz)');
    expect(sql).toContain("WHERE tenant_id = $1 AND session_id = $2 AND status = 'active'");
  });

  it('never revives an expired session: the idle boundary refuses without a write', async () => {
    const f = fixture();
    f.setNow('2026-10-31T01:05:00Z');
    expect(await createAuthSessionLoader(f.options)('session-a')).toBeNull();
    expect(f.touches()).toEqual([]);
  });

  it.each([
    ['status', 'revoked'],
    ['device_status', 'revoked'],
    ['staff_status', 'suspended'],
  ])('writes no activity for a refused session %s=%s', async (key, value) => {
    const f = fixture();
    f.setRows([{ ...row(), [String(key)]: value }]);
    expect(await createAuthSessionLoader(f.options)('session-a')).toBeNull();
    expect(f.touches()).toEqual([]);
  });

  it.each([[0], [2], [null], [undefined]])(
    'refuses when the activity write matches %s rows, as after a concurrent revocation',
    async (count) => {
      const f = fixture();
      f.setTouchRowCount(count);
      expect(await createAuthSessionLoader(f.options)('session-a')).toBeNull();
      expect(f.touches()).toHaveLength(1);
    },
  );

  it('propagates an activity write failure instead of returning the session', async () => {
    const f = fixture();
    const load = createAuthSessionLoader({
      ...f.options,
      async transaction(_tenantId, operation) {
        return operation({
          async query(sql) {
            if (sql.startsWith('UPDATE')) throw new Error('write refused');
            return { rows: [row()], rowCount: 1 };
          },
        });
      },
    });
    await expect(load('session-a')).rejects.toThrow('write refused');
  });

  it('uses current activity, exact idle expiry boundary, and active prompt window', async () => {
    const f = fixture();
    const load = createAuthSessionLoader(f.options);
    f.setNow('2026-10-31T01:04:00Z');
    expect(await load('session-a')).not.toBeNull();
    f.setNow('2026-10-31T01:05:00Z');
    expect(await load('session-a')).toBeNull();
    f.setRows([{ ...row(), last_activity_at: new Date('2026-10-31T01:04:00Z') }]);
    expect(await load('session-a')).not.toBeNull();
  });

  it('re-resolves trusted policy and falls back to strict timeout for malformed policy', async () => {
    const f = fixture();
    f.setNow('2026-10-31T01:06:00Z');
    let seconds = 600;
    let calls = 0;
    const load = createAuthSessionLoader({
      ...f.options,
      policy() {
        calls += 1;
        return { ...strictestSessionPolicy, role: 'staff', idleTimeoutSeconds: seconds };
      },
    });
    expect(await load('session-a')).not.toBeNull();
    seconds = Number.NaN;
    expect(await load('session-a')).toBeNull();
    expect(calls).toBe(2);
  });

  it('refuses malformed current time, missing rows and ambiguous duplicate rows', async () => {
    const f = fixture();
    const load = createAuthSessionLoader(f.options);
    f.setNow('invalid');
    expect(await load('session-a')).toBeNull();
    f.setRows([]);
    expect(await load('session-a')).toBeNull();
    f.setNow('2026-10-31T01:01:00Z');
    f.setRows([row(), row()]);
    expect(await load('session-a')).toBeNull();
    expect(f.touches()).toEqual([]);
  });

  it('loads a native portal session without a staff account, retaining valid step-up', async () => {
    const f = fixture();
    f.setRows([
      {
        ...row(),
        principal: 'portal',
        staff_account_id: null,
        assurance: 'aal1',
        staff_status: null,
        staff_person_id: null,
        step_up_at: '2026-10-31T01:00:30Z',
      },
    ]);
    const session = await createAuthSessionLoader(f.options)('session-a');
    expect(session).toMatchObject({
      principal: 'portal',
      assurance: 'aal1',
      stepUpAt: '2026-10-31T01:00:30.000Z',
    });
    expect(session).not.toHaveProperty('staffAccountId');
  });

  it('propagates storage failure instead of returning a fabricated session', async () => {
    const f = fixture();
    const load = createAuthSessionLoader({
      ...f.options,
      async transaction() {
        throw new Error('database unavailable');
      },
    });
    await expect(load('session-a')).rejects.toThrow('database unavailable');
  });
});

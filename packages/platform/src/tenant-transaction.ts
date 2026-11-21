/** WP-010: pooled transaction boundary; no driver or module runtime dependency. */
export interface SqlExecutor {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

export interface TenantPoolClient extends SqlExecutor {
  /** Passing an error discards an uncertain/broken connection instead of pooling it. */
  release(error?: Error): void;
}

export interface TenantPool {
  connect(): Promise<TenantPoolClient>;
}

export interface TenantTransactionRunner {
  transaction<T>(tenantId: string, operation: (exec: SqlExecutor) => Promise<T>): Promise<T>;
}

export class TenantTransactionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'TenantTransactionError';
  }
}

const tenantPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const roleSql = `SELECT current_user AS current_role, session_user AS login_role,
  c.rolsuper AS current_super, c.rolbypassrls AS current_bypass,
  c.rolcreaterole AS current_create_role, c.rolcreatedb AS current_create_db,
  c.rolreplication AS current_replication,
  s.rolsuper AS login_super, s.rolbypassrls AS login_bypass,
  s.rolcreaterole AS login_create_role, s.rolcreatedb AS login_create_db,
  s.rolreplication AS login_replication,
  current_setting('row_security') AS row_security
FROM pg_catalog.pg_roles c CROSS JOIN pg_catalog.pg_roles s
WHERE c.rolname = current_user AND s.rolname = session_user`;

/** Restricted login only: never SET ROLE or silently repair privileged configuration. */
export function createTenantTransactionRunner(
  pool: TenantPool,
  expectedRole = 'practicehub_app',
): TenantTransactionRunner {
  if (expectedRole !== 'practicehub_app') {
    throw new TenantTransactionError('Runtime role must be practicehub_app');
  }
  return {
    async transaction<T>(
      tenantId: string,
      operation: (exec: SqlExecutor) => Promise<T>,
    ): Promise<T> {
      if (typeof tenantId !== 'string' || !tenantPattern.test(tenantId)) {
        throw new TenantTransactionError('Invalid tenant binding');
      }
      const client = await pool.connect();
      let began = false;
      let discard: Error | undefined;
      try {
        await client.query('BEGIN');
        began = true;
        const roles = await client.query(roleSql);
        const role = roles.rows[0];
        const privilegeColumns = [
          'current_super',
          'current_bypass',
          'current_create_role',
          'current_create_db',
          'current_replication',
          'login_super',
          'login_bypass',
          'login_create_role',
          'login_create_db',
          'login_replication',
        ];
        if (
          roles.rows.length !== 1 ||
          role === undefined ||
          role.current_role !== expectedRole ||
          role.login_role !== expectedRole ||
          role.row_security !== 'on' ||
          privilegeColumns.some((key) => role[key] !== false)
        ) {
          throw new TenantTransactionError(
            'Database role is not the restricted configured runtime role',
          );
        }
        // Controlled vocabulary matches the frozen SET LOCAL tenant-binding convention.
        await client.query(`SET LOCAL practicehub.tenant_id = '${tenantId}';`);
        const result = await operation(client);
        try {
          await client.query('COMMIT');
        } catch (error) {
          discard = new TenantTransactionError('Commit outcome uncertain; connection discarded');
          throw error;
        }
        began = false;
        return result;
      } catch (error) {
        if (began) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackError) {
            discard = new TenantTransactionError('Rollback failed; connection discarded');
            throw new AggregateError([error, rollbackError], 'Transaction and rollback failed', {
              cause: rollbackError,
            });
          }
        } else {
          discard = new TenantTransactionError('Begin failed; connection discarded');
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
  };
}

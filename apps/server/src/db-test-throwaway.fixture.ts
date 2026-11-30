import { readFileSync } from 'node:fs';

import type pg from 'pg';
import type {} from 'vitest';

// WP-DBTEST-THROWAWAY: the one rule for database tests that commit a capability transition.
// They run only on a throwaway copy of a seeded database (`practicehub_tw_<run>`), which the
// runner creates from a template before the run and drops after it. Dropping the database is the
// only cleanup: such a test never deletes a capability event or restores a grant.

const throwawayName = /^practicehub_tw_[a-z0-9]{6,24}$/;

/** The loopback endpoint and throwaway database name the runner gave; refuses anything else. */
export function loopbackEndpoint(env: NodeJS.ProcessEnv = process.env) {
  const host = env['PRACTICEHUB_DB_HOST'];
  const port = Number(env['PRACTICEHUB_DB_PORT']);
  if (
    !host ||
    !['127.0.0.1', '::1'].includes(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error('Explicit prepared loopback endpoint required');
  return { host, port };
}

declare module 'vitest' {
  interface ProvidedContext {
    staffCopy: string;
    adminCopy: string;
  }
}

export function throwawayTarget(database: string) {
  if (!throwawayName.test(database))
    throw new Error('Expected a generated throwaway database name');
  return { ...loopbackEndpoint(), database };
}

/** The capability event ids the canonical seed declares, in file order. */
export function seedCapabilityEventIds(
  seed = readFileSync(
    new URL('../../../infra/postgres/seed/005-capability-seed.sql', import.meta.url),
    'utf8',
  ),
): readonly string[] {
  return [...new Set(seed.match(/synthetic-cap-evt-\d{4}/g) ?? [])];
}

/**
 * Refuses unless the owner connection is on the named throwaway database and that database is
 * exactly as seeded for capabilities: event ids equal to the seed's, no more and no fewer.
 */
export async function assertFreshThrowaway(owner: pg.Client, database: string): Promise<void> {
  const current = await owner.query('SELECT current_database() AS name');
  if (current.rows[0]?.['name'] !== database)
    throw new Error('Connected database is not the named throwaway database');
  const events = await owner.query(
    'SELECT event_id FROM platform_core.capability_event ORDER BY event_id',
  );
  const found = events.rows.map((row) => String(row['event_id']));
  const seeded = [...seedCapabilityEventIds()].sort();
  if (found.length !== seeded.length || found.some((id, i) => id !== seeded[i]))
    throw new Error('Throwaway database is not as seeded: capability events differ');
}

/** The staff journey's own activation step (tools/scripts/local-staff.mjs), never a seed. */
export function journeyActivationSql(): string {
  return readFileSync(
    new URL('../../../infra/postgres/staff-journey/capability-activation.sql', import.meta.url),
    'utf8',
  );
}

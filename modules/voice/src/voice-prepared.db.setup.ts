import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterEach, beforeEach } from 'vitest';

/**
 * Supplies the prepared-voice proof with a restricted-role connection to an explicitly named
 * local synthetic database. Nothing is defaulted: without PH_VOICE_PREPARED_DB_PORT no client
 * is attached and the proof fails with its own "client required" message.
 * The host is always loopback; the password is the synthetic one in migration 0001.
 */
const port = process.env.PH_VOICE_PREPARED_DB_PORT;
let client: Client | undefined;

beforeEach(async (context) => {
  if (port === undefined) return;
  if (!/^\d{4,5}$/.test(port)) throw new Error('PH_VOICE_PREPARED_DB_PORT must be a port number');
  const tenancy = readFileSync(
    fileURLToPath(new URL('../../platform-core/migrations/0001-tenancy.sql', import.meta.url)),
    'utf8',
  );
  const password = /ROLE practicehub_app WITH PASSWORD '([^']+)'/.exec(tenancy)?.[1];
  if (password === undefined) throw new Error('synthetic application role not found');
  client = new Client({
    host: '127.0.0.1',
    port: Number(port),
    database: 'practicehub',
    user: 'practicehub_app',
    password,
  });
  await client.connect();
  context.preparedVoiceClient = client;
});

afterEach(async () => {
  await client?.end();
  client = undefined;
});

import type { Client } from 'pg';
import { it } from 'vitest';

import { verifyPreparedVoice } from './voice-prepared-proof.js';

declare module 'vitest' {
  interface TestContext {
    preparedVoiceClient?: Pick<Client, 'query'>;
  }
}

it('matches prepared denied recording and after-hours triage through the application role', async (context) => {
  const db = context.preparedVoiceClient;
  if (!db) throw new Error('Admitted prepared voice application client required');
  await verifyPreparedVoice((sql, values) => db.query(sql, values));
});

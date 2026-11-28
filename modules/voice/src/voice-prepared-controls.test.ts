import { expect, it } from 'vitest';
import { verifyPreparedVoice } from './voice-prepared-proof.js';

const tenant = 'northwind-synthetic';
const callId = 'wp046-denied-voicemail';
const denied = {
  state: 'voicemail',
  direction: 'inbound',
  rule: 'all-party',
  outcome: 'unrecorded-service',
  workflow_permitted: true,
  playback_permitted: false,
  transcript_permitted: false,
  legal_hold: false,
  urgency: 'urgent',
  paged_on_call: true,
  context_package_ref: 'ctx:oncall:' + tenant + ':' + callId,
  work_item_id: 'wi:page:' + callId,
  synthetic: true,
};

it.each([
  'expected',
  'role',
  'recording',
  'playback',
  'transcript',
  'call_session',
  'recording_decision',
  'voicemail_triage',
  'read error',
  'rollback error',
])('checks the prepared projection and transaction cleanup for %s', async (scenario) => {
  const commands: string[] = [];
  let scope: string | undefined;
  const proof = verifyPreparedVoice(async (sql, values) => {
    commands.push(sql);
    if (sql === 'BEGIN READ ONLY') return { rows: [] };
    if (sql === 'ROLLBACK') {
      if (scenario === 'rollback error') throw new Error('rollback failed');
      return { rows: [] };
    }
    if (sql === 'SELECT current_user AS role') {
      return { rows: [{ role: scenario === 'role' ? 'other' : 'practicehub_app' }] };
    }
    if (sql.startsWith('SELECT set_config')) {
      scope = values?.[0];
      return { rows: [] };
    }
    expect(values).toEqual([tenant, callId]);
    if (sql.includes('JOIN voice.voicemail_triage')) {
      expect(scope).toBe(tenant);
      if (scenario === 'read error') throw new Error('read failed');
      return {
        rows: [
          {
            ...denied,
            playback_permitted: scenario === 'playback',
            transcript_permitted: scenario === 'transcript',
            outcome: scenario === 'recording' ? 'recording-permitted' : denied.outcome,
          },
        ],
      };
    }
    expect(scope).toBe('riverbend-synthetic');
    expect(sql).toMatch(
      /^SELECT 1 FROM voice\.(call_session|recording_decision|voicemail_triage) WHERE/,
    );
    return { rows: sql.includes('voice.' + scenario + ' ') ? [{}] : [] };
  });
  if (scenario === 'expected') await proof;
  else await expect(proof).rejects.toThrow();
  expect(commands[0]).toBe('BEGIN READ ONLY');
  expect(commands.at(-1)).toBe('ROLLBACK');
  if (scenario === 'role') expect(commands).toHaveLength(3);
});

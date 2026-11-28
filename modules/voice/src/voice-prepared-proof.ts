import assert from 'node:assert/strict';

import {
  applyRecordingDecision,
  openCall,
  playRecording,
  sendToVoicemail,
  triageAfterHoursVoicemail,
} from './index.js';
import { wp011LocationDoubleV1 } from './testing/wp011-location-double-v1.js';
import { wp023OnCallDoubleV1 } from './testing/wp023-oncall-double-v1.js';
import { wp045UrgencyDoubleV1 } from './testing/wp045-urgency-double-v1.js';
import { legalHoldRegistryDoubleV1 } from './testing/legal-hold-registry-double-v1.js';

/** The caller owns an idle, admitted restricted-role connection for the entire transaction. */
export async function verifyPreparedVoice(
  query: (sql: string, values?: string[]) => Promise<{ rows: readonly unknown[] }>,
): Promise<void> {
  const tenant = 'northwind-synthetic';
  const callId = 'wp046-denied-voicemail';
  const voicemail = sendToVoicemail(
    openCall({ tenantId: tenant, callId, synthetic: true, direction: 'inbound' }),
  );
  const { recording } = applyRecordingDecision(voicemail, {
    parties: [{ partyId: 'synthetic-caller', role: 'caller', consent: 'refused' }],
    recordingBytesPresent: false,
    jurisdiction: 'NV',
    location: wp011LocationDoubleV1(),
    legalHoldRegistry: legalHoldRegistryDoubleV1(),
  });
  if (!recording) throw new Error('Missing recording decision');
  assert.equal(recording.outcome, 'unrecorded-service');
  assert.throws(() => playRecording(recording), /playback blocked/);
  const triage = triageAfterHoursVoicemail({
    session: voicemail,
    afterHours: true,
    transcriptRef: null,
    urgency: wp045UrgencyDoubleV1('routine'),
    onCall: wp023OnCallDoubleV1(),
  });
  await query('BEGIN READ ONLY');
  try {
    const identity = await query('SELECT current_user AS role');
    assert.deepEqual(identity.rows, [{ role: 'practicehub_app' }]);
    await query("SELECT set_config('practicehub.tenant_id', $1, true)", [tenant]);
    const detail = await query(
      `SELECT c.state, c.direction, d.rule, d.outcome, d.workflow_permitted, d.transcript_permitted,
              d.playback_permitted, d.legal_hold, t.urgency, t.paged_on_call, t.context_package_ref,
              t.work_item_id, c.synthetic AND d.synthetic AND t.synthetic AS synthetic
       FROM voice.call_session c
       JOIN voice.recording_decision d USING (tenant_id, call_id)
       JOIN voice.voicemail_triage t USING (tenant_id, call_id)
       WHERE c.tenant_id = $1 AND c.call_id = $2`,
      [tenant, callId],
    );
    assert.deepEqual(detail.rows, [
      {
        state: voicemail.state,
        direction: voicemail.direction,
        rule: recording.rule,
        outcome: recording.outcome,
        workflow_permitted: recording.workflowPermitted,
        transcript_permitted: recording.transcriptPermitted,
        playback_permitted: recording.playbackPermitted,
        legal_hold: recording.legalHold,
        urgency: triage.urgency,
        paged_on_call: triage.pagedOnCall,
        work_item_id: triage.workItemId,
        context_package_ref: triage.contextPackageRef,
        synthetic: true,
      },
    ]);
    await query("SELECT set_config('practicehub.tenant_id', $1, true)", ['riverbend-synthetic']);
    for (const relation of ['call_session', 'recording_decision', 'voicemail_triage']) {
      const hidden = await query(
        `SELECT 1 FROM voice.${relation} WHERE tenant_id=$1 AND call_id=$2`,
        [tenant, callId],
      );
      assert.deepEqual(hidden.rows, []);
    }
  } finally {
    await query('ROLLBACK');
  }
}

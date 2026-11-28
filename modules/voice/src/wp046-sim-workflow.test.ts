import { expect, it } from 'vitest';
import { TwilioSimVoice } from '@practicehub/twilio-sim-voice';
import {
  openCall,
  sendToVoicemail,
  applyRecordingDecision,
  playRecording,
  triageAfterHoursVoicemail,
} from './index.js';
import { wp011LocationDoubleV1 } from './testing/wp011-location-double-v1.js';
import { legalHoldRegistryDoubleV1 } from './testing/legal-hold-registry-double-v1.js';
import { wp045UrgencyDoubleV1 } from './testing/wp045-urgency-double-v1.js';
import { wp023OnCallDoubleV1 } from './testing/wp023-oncall-double-v1.js';

it('replays one synthetic voicemail drop and routes refused recording without a transcript', () => {
  const sim = new TwilioSimVoice();
  const effect = sim.dispatch({
    tenantId: 'northwind-synthetic',
    callId: 'wp046-denied-voicemail',
    operation: 'voicemail-drop',
    idempotencyKey: 'wp046-drop',
    synthetic: true,
  });
  expect(sim.dispatch({ ...effect })).toBe(effect);
  expect(() => sim.dispatch({ ...effect, callId: 'different-call' })).toThrow(/different payload/);
  const session = applyRecordingDecision(
    sendToVoicemail(openCall({ ...effect, direction: 'inbound' })),
    {
      parties: [{ partyId: 'synthetic-caller', role: 'caller', consent: 'refused' }],
      recordingBytesPresent: false,
      jurisdiction: 'NV',
      location: wp011LocationDoubleV1(),
      legalHoldRegistry: legalHoldRegistryDoubleV1(),
    },
  );
  expect(session.recording).toMatchObject({
    outcome: 'unrecorded-service',
    workflowPermitted: true,
    playbackPermitted: false,
    transcriptPermitted: false,
  });
  const { recording } = session;
  if (!recording) throw new Error('Missing recording decision');
  expect(() => playRecording(recording)).toThrow(/playback blocked/);
  const triage = triageAfterHoursVoicemail({
    session,
    afterHours: true,
    transcriptRef: null,
    urgency: wp045UrgencyDoubleV1('routine'),
    onCall: wp023OnCallDoubleV1(),
  });
  expect(triage).toMatchObject({
    tenantId: effect.tenantId,
    callId: effect.callId,
    urgency: 'urgent',
    pagedOnCall: true,
    workItemId: 'wi:page:wp046-denied-voicemail',
    contextPackageRef: 'ctx:oncall:northwind-synthetic:wp046-denied-voicemail',
  });
});

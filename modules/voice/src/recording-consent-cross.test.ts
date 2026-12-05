/**
 * Consent cross-check (pair 9): recording consent that changes during a call (WP-046).
 *
 * Voice has no outbound send in this package; its consent rule is all-party recording
 * consent. The cross-check is the same shape as the send fence: a decision made on an
 * earlier consent answer must not keep permitting once consent is withdrawn.
 */
import { describe, expect, it } from 'vitest';

import {
  answerCall,
  applyRecordingDecision,
  completeCall,
  openCall,
  sendToVoicemail,
} from './call-workflow.js';
import { playRecording } from './playback.js';
import { decideRecording, schedulePurge } from './recording-consent.js';
import { legalHoldRegistryDoubleV1 } from './testing/legal-hold-registry-double-v1.js';
import { wp011LocationDoubleV1 } from './testing/wp011-location-double-v1.js';
import type { ConsentCapture, VoiceParty } from './types.js';

const tenantId = 'northwind-synthetic';
const callId = 'cross-call-1';

const parties = (callee: ConsentCapture, extra: readonly VoiceParty[] = []): VoiceParty[] => [
  { partyId: 'caller', role: 'caller', consent: 'granted' },
  { partyId: 'callee', role: 'callee', consent: callee },
  ...extra,
];

const policy = (holds: readonly string[] = []) => ({
  location: wp011LocationDoubleV1(),
  jurisdiction: 'NV',
  legalHoldRegistry: legalHoldRegistryDoubleV1([...holds]),
});

const liveCall = () =>
  answerCall(openCall({ tenantId, callId, direction: 'inbound', synthetic: true }));

describe('recording consent withdrawn during a call (cross-check)', () => {
  it('a party who withdraws after recording started: the bytes are quarantined and playback and transcript stop', () => {
    const recording = applyRecordingDecision(liveCall(), {
      ...policy(),
      parties: parties('granted'),
      recordingBytesPresent: true,
    });
    expect(recording.recording?.outcome).toBe('recording-permitted');
    if (recording.recording === null) throw new Error('fixture: decision expected');
    expect(playRecording(recording.recording)).toEqual({ played: true });

    const withdrawn = applyRecordingDecision(recording, {
      ...policy(),
      parties: parties('refused'),
      recordingBytesPresent: true,
    });
    const decision = withdrawn.recording;
    if (decision === null) throw new Error('fixture: decision expected');
    expect(decision).toMatchObject({
      tenantId,
      callId,
      outcome: 'quarantined',
      playbackPermitted: false,
      transcriptPermitted: false,
      workflowPermitted: true,
    });
    expect(() => playRecording(decision)).toThrow(/playback blocked/);
    expect(schedulePurge(decision).outcome).toBe('purge-required');
  });

  it('a withdrawal on a call under legal hold retains the bytes and still blocks playback', () => {
    const withdrawn = applyRecordingDecision(liveCall(), {
      ...policy([callId]),
      parties: parties('refused'),
      recordingBytesPresent: true,
    });
    const decision = withdrawn.recording;
    if (decision === null) throw new Error('fixture: decision expected');
    expect(decision.outcome).toBe('legal-hold-retain');
    expect(() => playRecording(decision)).toThrow(/playback blocked/);
    expect(() => schedulePurge(decision)).toThrow(/only scheduled from quarantine/);
  });

  it.each(['missing', 'uncertain', 'refused'] as const)(
    'a party who joins mid-call with %s consent ends the all-party permission',
    (consent) => {
      const before = applyRecordingDecision(liveCall(), {
        ...policy(),
        parties: parties('granted'),
        recordingBytesPresent: true,
      });
      expect(before.recording?.playbackPermitted).toBe(true);
      const joined = applyRecordingDecision(before, {
        ...policy(),
        parties: parties('granted', [{ partyId: 'joined', role: 'additional', consent }]),
        recordingBytesPresent: true,
      });
      const decision = joined.recording;
      if (decision === null) throw new Error('fixture: decision expected');
      expect(decision.outcome).toBe(consent === 'refused' ? 'quarantined' : 'hold-human-verify');
      expect(decision.playbackPermitted).toBe(false);
      expect(decision.transcriptPermitted).toBe(false);
      expect(() => playRecording(decision)).toThrow(/playback blocked/);
    },
  );

  it('a withdrawal before any bytes exist keeps the call in service, unrecorded', () => {
    const decision = applyRecordingDecision(liveCall(), {
      ...policy(),
      parties: parties('refused'),
      recordingBytesPresent: false,
    }).recording;
    expect(decision).toMatchObject({
      outcome: 'unrecorded-service',
      workflowPermitted: true,
      playbackPermitted: false,
      transcriptPermitted: false,
    });
  });

  it('a grant by one party never repairs another party refusal, in any order', () => {
    for (const order of [
      parties('refused'),
      [...parties('refused')].reverse(),
      parties('granted', [{ partyId: 'late', role: 'additional', consent: 'refused' }]),
    ]) {
      const decision = decideRecording({
        ...policy(),
        tenantId,
        callId,
        parties: order,
        recordingBytesPresent: true,
        synthetic: true,
      });
      expect(decision.playbackPermitted).toBe(false);
    }
  });

  it('a withdrawal left on voicemail is applied to the voicemail recording', () => {
    const voicemail = sendToVoicemail(liveCall());
    const decision = applyRecordingDecision(voicemail, {
      ...policy(),
      parties: [{ partyId: 'caller', role: 'caller', consent: 'refused' }],
      recordingBytesPresent: true,
    }).recording;
    expect(decision?.outcome).toBe('quarantined');
  });

  it("a legal hold on another call does not change this call's withdrawal outcome", () => {
    // The hold registry is keyed by call: a hold on cross-call-2 must not turn this call's
    // quarantine (purge path) into a retained recording, and must apply to cross-call-2.
    const holds = policy(['cross-call-2']);
    const mine = applyRecordingDecision(liveCall(), {
      ...holds,
      parties: parties('refused'),
      recordingBytesPresent: true,
    }).recording;
    const other = applyRecordingDecision(
      answerCall(
        openCall({
          tenantId: 'riverbend-synthetic',
          callId: 'cross-call-2',
          direction: 'inbound',
          synthetic: true,
        }),
      ),
      { ...holds, parties: parties('refused'), recordingBytesPresent: true },
    ).recording;
    expect(mine).toMatchObject({ tenantId, callId, outcome: 'quarantined', legalHold: false });
    expect(other).toMatchObject({
      tenantId: 'riverbend-synthetic',
      callId: 'cross-call-2',
      outcome: 'legal-hold-retain',
      legalHold: true,
    });
    if (mine === null) throw new Error('fixture: decision expected');
    expect(schedulePurge(mine).outcome).toBe('purge-required');
  });

  it('OPEN GAP (D-INT-4, VOICE-WITHDRAW): after completion a withdrawal cannot be applied and the stored recording still plays', () => {
    // Pins today's behaviour. When VOICE-WITHDRAW lands, this case flips: the withdrawal is
    // applied to the completed call and playback is blocked.
    const completed = completeCall(
      applyRecordingDecision(liveCall(), {
        ...policy(),
        parties: parties('granted'),
        recordingBytesPresent: true,
      }),
    );
    expect(() =>
      applyRecordingDecision(completed, {
        ...policy(),
        parties: parties('refused'),
        recordingBytesPresent: true,
      }),
    ).toThrow(/in-progress or voicemail/);
    if (completed.recording === null) throw new Error('fixture: decision expected');
    expect(playRecording(completed.recording)).toEqual({ played: true });
  });

  it('decideRecording on its own (detached from any call) quarantines a refused all-party set', () => {
    const completed = completeCall(
      applyRecordingDecision(liveCall(), {
        ...policy(),
        parties: parties('granted'),
        recordingBytesPresent: true,
      }),
    );
    expect(completed.recording?.playbackPermitted).toBe(true);
    const later = decideRecording({
      ...policy(),
      tenantId: completed.tenantId,
      callId: completed.callId,
      parties: parties('refused'),
      recordingBytesPresent: true,
      synthetic: true,
    });
    expect(later.outcome).toBe('quarantined');
    expect(() => playRecording(later)).toThrow(/playback blocked/);
  });
});

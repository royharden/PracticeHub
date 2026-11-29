/**
 * Consent cross-check (pair 9): consent-at-send on the v2 path, `sendWithFailover`.
 *
 * Facts are loaded from a consent ledger built with the real WP-018 functions, and the
 * real suppression and send-window evaluators decide. Each case moves the ledger at one
 * named point of the attempt and counts provider calls.
 */
import {
  appendConsentEvent,
  resolveConsentState,
  type ConsentAction,
  type ConsentAuditInput,
  type ConsentEvent,
} from '@practicehub/consent';
import { describe, expect, it } from 'vitest';

import type { PreflightDeps } from './preflight.js';
import { evaluateSendWindow } from './quiet-hours.js';
import {
  sendWithFailover,
  type RailSendRequest,
  type SendPorts,
  type SendRail,
} from './send-orchestrator.js';
import { evaluateSuppression } from './suppression.js';
import { sha256Hex } from './template-policy.js';
import type { ThreadV2 } from './thread-v2.js';
import {
  railContracts,
  type ApprovedTemplate,
  type IntentState,
  type PreflightFacts,
  type ProviderResult,
  type RailEligibility,
  type RailId,
  type SendIntent,
  type VisibleWorkRequest,
} from './v2-contract.js';

const tenantId = 'northwind-synthetic';
const personRef = 'cross-person-v2';
const attemptAt = '2026-09-12T14:00:00Z';
const realDeps: PreflightDeps = { evaluateSendWindow, evaluateSuppression };

const thread: ThreadV2 = {
  tenantId,
  threadId: 'cross-thread-v2',
  personRef,
  workItemId: 'cross-work-v2',
  channel: 'sms',
  purpose: 'operations',
  ownerRef: 'guide-1',
  escalated: false,
  status: 'open',
  messages: [],
  resolutionDisposition: null,
  resolutionEvidenceRef: null,
  endpointRef: 'synthetic-phone:cross',
  identityPosture: 'matched',
  subjectRef: personRef,
  actorRef: personRef,
  proxyAuthorityRef: null,
  owningAddressRef: 'synthetic-number:northwind-main',
  authorityEpoch: 2,
  historyCompleteness: 'complete',
  historyEvidenceRef: null,
};

const intent: SendIntent = {
  tenantId,
  threadId: thread.threadId,
  messageId: 'cross-message-v2',
  intentSeq: 1,
  idempotencyKey: 'cross-intent-v2',
  personRef,
  endpointRef: 'synthetic-phone:cross',
  channel: 'sms',
  purpose: 'operations',
  urgency: 'routine',
  payloadRef: 'payload:cross-v2',
  templateRef: 'template:visit-reminder',
  templateVersion: 'v1',
  owningAddressRef: 'synthetic-number:northwind-main',
  authorityEpoch: 2,
  requestedAt: attemptAt,
  expiresAt: null,
};

const content = 'You have a visit coming up. Sign in to the portal for details.';
const template: ApprovedTemplate = {
  templateRef: 'template:visit-reminder',
  version: 'v1',
  state: 'approved',
  channels: ['sms'],
  purposes: ['operations'],
  content,
  contentSha256: sha256Hex(content),
  mergeFields: [],
  approvedBy: ['compliance-privacy-officer', 'practice-manager'],
  approvedAt: '2026-09-01T00:00:00Z',
  synthetic: true,
};

function railFacts(railId: RailId): RailEligibility {
  return {
    railId,
    baaCovered: true,
    campaign: {
      state: 'registered',
      registryVersion: 'synthetic-10dlc-registry-v1',
      campaignRef: 'campaign:visit-reminders',
      purposes: ['treatment', 'operations'],
    },
    sendAuthoritativeAddressRefs: ['synthetic-number:northwind-main'],
    health: 'healthy',
    upstreamRef: railId === 'RAIL-003' ? 'upstream:a' : 'upstream:b',
  };
}

function providerResult(
  railId: RailId,
  attemptId: string,
  effectState: 'landed' | 'not-landed',
): ProviderResult {
  return {
    providerClass: railContracts[railId].providerClass,
    providerContractVersion: railContracts[railId].contractVersion,
    railId,
    attemptId,
    effectKey: `effect:${attemptId}`,
    receiptRef: null,
    status: effectState === 'landed' ? 'accepted' : 'unavailable',
    effectState,
    requiresReconciliation: false,
    retryAfterSeconds: null,
    synthetic: true,
  };
}

type Step = 'facts' | 'audit' | 'decision' | 'send' | 'attempt';

/** Runs one send. `at` names the moment the ledger changes: the n-th time a step is reached
 * on a rail, before that step does its own work. */
async function run(options: {
  readonly primary?: 'landed' | 'not-landed';
  readonly change?: {
    readonly at: `${Step}:${RailId}`;
    readonly action: ConsentAction;
    readonly effectiveAt?: string;
  };
}) {
  let log: readonly ConsentEvent[] = [];
  let seq = 0;
  const record = (action: ConsentAction, effectiveAt: string): void => {
    seq += 1;
    log = appendConsentEvent(log, {
      consentEventId: `cross-v2-${String(seq)}`,
      tenantId,
      personRef,
      scope: { type: 'communication', channel: 'sms', purpose: 'operations' },
      action,
      effectiveAt,
      source: 'portal_form',
      evidenceRef: `cross:v2-evidence-${String(seq)}`,
      jurisdiction: 'FL',
      policyVersion: 'cross-synthetic-v1',
      quietHoursTz: 'America/New_York',
      synthetic: true,
    }).log;
  };
  record('grant', '2026-09-01T00:00:00Z');

  const calls: string[] = [];
  const audits: ConsentAuditInput[] = [];
  const work: VisibleWorkRequest[] = [];
  const states: IntentState[] = [];
  let currentRail: RailId = 'RAIL-003';
  const reach = (step: Step, railId: RailId): void => {
    const name = `${step}:${railId}`;
    if (options.change?.at === name && !calls.includes(name)) {
      record(options.change.action, options.change.effectiveAt ?? '2026-09-12T13:59:59Z');
    }
    calls.push(name);
  };
  const ports: SendPorts = {
    persistIntent: () => Promise.resolve({ created: true, state: 'prepared' }),
    claimIntent: () => Promise.resolve(true),
    nextAttemptOrdinal: () => Promise.resolve(1),
    loadFacts: ({ railId }) => {
      currentRail = railId;
      reach('facts', railId);
      const facts: PreflightFacts = {
        consentState: resolveConsentState(log, personRef, {
          type: 'communication',
          channel: 'sms',
          purpose: 'operations',
        }),
        carrierStopSet: false,
        directives: [],
        rails: [railFacts('RAIL-003'), railFacts('RAIL-004')],
        template,
        quietHoursOverride: null,
      };
      return Promise.resolve(facts);
    },
    appendConsentAudit: (audit) => {
      reach('audit', currentRail);
      audits.push(audit);
      return Promise.resolve();
    },
    recordDecision: ({ railId }) => {
      reach('decision', railId);
      return Promise.resolve();
    },
    recordAttempt: ({ result }) => {
      reach('attempt', result.railId);
      return Promise.resolve();
    },
    setIntentState: ({ state }) => {
      states.push(state);
      return Promise.resolve();
    },
    queueReconciliation: () => Promise.resolve(),
    openVisibleWork: (request) => {
      work.push(request);
      return Promise.resolve();
    },
    now: () => attemptAt,
  };
  const railFor = (railId: RailId, effect: 'landed' | 'not-landed'): SendRail => ({
    send: (request: RailSendRequest) => {
      reach('send', railId);
      return Promise.resolve(providerResult(railId, request.attemptId, effect));
    },
  });
  const out = await sendWithFailover({
    deps: realDeps,
    ports,
    thread,
    intent,
    actorRef: 'cross-worker',
    primary: { railId: 'RAIL-003', rail: railFor('RAIL-003', options.primary ?? 'landed') },
    secondary: { railId: 'RAIL-004', rail: railFor('RAIL-004', 'landed') },
  });
  const sends = calls.filter((call) => call.startsWith('send:'));
  return { out, calls, sends, audits, work, states };
}

describe('consent at the send attempt on the v2 path (cross-check)', () => {
  it('baseline: the real evaluators and a ledger opt-in send once on the primary rail', async () => {
    const { out, sends, audits } = await run({});
    expect(out.outcome).toBe('primary');
    expect(sends).toEqual(['send:RAIL-003']);
    expect(audits.map((audit) => audit.decision)).toEqual(['allow']);
  });

  it.each([
    ['revoke', 'opted-out'],
    ['block', 'blocked'],
    ['expire', 'consent-expired'],
  ] as const)(
    'a %s on the ledger after the intent was persisted is seen by the attempt-time facts: no send',
    async (action, reason) => {
      const { out, sends, audits, work, states } = await run({
        change: { at: 'facts:RAIL-003', action },
      });
      expect(sends).toEqual([]);
      expect(out).toMatchObject({ outcome: 'blocked', denial: 'consent-denied' });
      expect(audits.map((audit) => audit.detail.reason)).toEqual([reason]);
      expect(audits[0]).toMatchObject({ tenantId, decision: 'deny', action: 'send-refused' });
      expect(states).toEqual(['blocked']);
      expect(work.map((entry) => entry.kind)).toEqual(['consent-gap-outreach']);
    },
  );

  it('a revocation between a known not-landed primary and the failover stops the secondary', async () => {
    const { out, sends, audits } = await run({
      primary: 'not-landed',
      change: { at: 'attempt:RAIL-003', action: 'revoke' },
    });
    expect(sends).toEqual(['send:RAIL-003']);
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'consent-denied' });
    expect(out.secondary).toBeNull();
    expect(audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
  });

  // WP-044-FENCE on the v2 path: the same race the v1 fence closes. The attempt-time facts
  // allow; the revocation reaches the ledger while that allow decision is being written
  // (consent audit, then decision record); the provider call must not happen.
  it.each(['audit:RAIL-003', 'decision:RAIL-003'] as const)(
    'a revocation that lands at %s, after the allow decision and before the provider call, sends nothing',
    async (at) => {
      const { out, sends, audits } = await run({ change: { at, action: 'revoke' } });
      expect(sends).toEqual([]);
      expect(out.outcome).toBe('blocked');
      expect(audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
    },
  );

  it.each(['audit:RAIL-004', 'decision:RAIL-004'] as const)(
    'a revocation that lands at %s during failover sends nothing on the secondary',
    async (at) => {
      const { out, sends } = await run({
        primary: 'not-landed',
        change: { at, action: 'revoke' },
      });
      expect(sends).toEqual(['send:RAIL-003']);
      expect(out.secondary).toBeNull();
    },
  );
});

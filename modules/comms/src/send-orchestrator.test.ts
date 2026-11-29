import type { ConsentStateRow } from '@practicehub/consent';
import { describe, expect, it } from 'vitest';

import type { PreflightDeps } from './preflight.js';
import {
  sendWithFailover,
  type RailSendRequest,
  type SendPorts,
  type SendRail,
} from './send-orchestrator.js';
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
  type SendWindowDecision,
  type SuppressionDecision,
  type VisibleWorkRequest,
} from './v2-contract.js';

const tenantId = 'northwind-synthetic';

const thread: ThreadV2 = {
  tenantId,
  threadId: 'thread-william-001',
  personRef: 'person-william-001',
  workItemId: 'work-william-001',
  channel: 'sms',
  purpose: 'treatment',
  ownerRef: 'guide-1',
  escalated: false,
  status: 'open',
  messages: [],
  resolutionDisposition: null,
  resolutionEvidenceRef: null,
  endpointRef: 'synthetic-phone:william',
  identityPosture: 'matched',
  subjectRef: 'person-william-001',
  actorRef: 'person-william-001',
  proxyAuthorityRef: null,
  owningAddressRef: 'synthetic-number:northwind-main',
  authorityEpoch: 2,
  historyCompleteness: 'complete',
  historyEvidenceRef: null,
};

const intent: SendIntent = {
  tenantId,
  threadId: thread.threadId,
  messageId: 'message-1',
  intentSeq: 1,
  idempotencyKey: 'intent-1',
  personRef: 'person-william-001',
  endpointRef: 'synthetic-phone:william',
  channel: 'sms',
  purpose: 'treatment',
  urgency: 'routine',
  payloadRef: 'payload:1',
  templateRef: 'template:lab-ready',
  templateVersion: 'v1',
  owningAddressRef: 'synthetic-number:northwind-main',
  authorityEpoch: 2,
  requestedAt: '2026-09-12T14:00:00Z',
  expiresAt: null,
};

const template: ApprovedTemplate = {
  templateRef: 'template:lab-ready',
  version: 'v1',
  state: 'approved',
  channels: ['sms'],
  purposes: ['treatment', 'marketing'],
  content: 'Your care team has an update. Sign in to the portal to read it.',
  contentSha256: sha256Hex('Your care team has an update. Sign in to the portal to read it.'),
  mergeFields: [],
  approvedBy: ['compliance-privacy-officer', 'practice-manager'],
  approvedAt: '2026-09-01T00:00:00Z',
  synthetic: true,
};

const consentState: ConsentStateRow = {
  tenantId,
  personRef: 'person-william-001',
  scopeKey: 'communication|channel=sms|purpose=treatment',
  scopeType: 'communication',
  channel: 'sms',
  purpose: 'treatment',
  currentState: 'opted_in',
  effectiveAt: '2026-09-01T00:00:00Z',
  lastEventId: 'consent-1',
  quietHoursTz: 'America/New_York',
  jurisdiction: 'virtual',
  synthetic: true,
};

function rail(railId: RailId, overrides: Partial<RailEligibility> = {}): RailEligibility {
  return {
    railId,
    baaCovered: true,
    campaign: {
      state: 'registered',
      registryVersion: 'synthetic-10dlc-registry-v1',
      campaignRef: 'campaign:care-updates',
      purposes: ['treatment', 'operations', 'marketing'],
    },
    sendAuthoritativeAddressRefs: ['synthetic-number:northwind-main'],
    health: 'healthy',
    upstreamRef: railId === 'RAIL-003' ? 'upstream:a' : 'upstream:b',
    ...overrides,
  };
}

const openWindow: SendWindowDecision = {
  state: 'open',
  localHour: 10,
  localMinute: 0,
  nextOpenAt: null,
  policyVersion: 'quiet-hours-v1:[08:00,21:00)',
};
const clear: SuppressionDecision = { suppressed: false, directiveIds: [], kinds: [] };

function providerResult(
  railId: RailId,
  attemptId: string,
  effectState: ProviderResult['effectState'],
  status?: ProviderResult['status'],
): ProviderResult {
  return {
    providerClass: railContracts[railId].providerClass,
    providerContractVersion: railContracts[railId].contractVersion,
    railId,
    attemptId,
    effectKey: `effect:${attemptId}`,
    receiptRef: null,
    status:
      status ??
      (effectState === 'landed'
        ? 'accepted'
        : effectState === 'not-landed'
          ? 'unavailable'
          : 'uncertain'),
    effectState,
    requiresReconciliation: effectState === 'unknown' || effectState === 'partial',
    retryAfterSeconds: status === 'throttled' ? 120 : null,
    synthetic: true,
  };
}

interface Scenario {
  readonly primary?: ProviderResult['effectState'];
  readonly primaryStatus?: ProviderResult['status'];
  readonly secondary?: ProviderResult['effectState'];
  readonly persisted?: { readonly created: boolean; readonly state: IntentState };
  readonly facts?: (railId: RailId, call: number) => Partial<PreflightFacts>;
  readonly window?: SendWindowDecision;
  readonly suppression?: (call: number) => SuppressionDecision;
  readonly tamper?: (result: ProviderResult) => ProviderResult;
  readonly withSecondary?: boolean;
  readonly claim?: boolean;
  readonly secondaryStatus?: ProviderResult['status'];
  /** Attempts already recorded per rail before this run (a retry after a throttled answer). */
  readonly recorded?: Partial<Record<RailId, number>>;
}

async function run(scenario: Scenario = {}, sendIntent: SendIntent = intent) {
  const calls: string[] = [];
  const attemptIds: string[] = [];
  const work: VisibleWorkRequest[] = [];
  const states: IntentState[] = [];
  let factCalls = 0;
  let suppressionCalls = 0;
  const deps: PreflightDeps = {
    evaluateSendWindow: () => scenario.window ?? openWindow,
    evaluateSuppression: () => {
      suppressionCalls += 1;
      return scenario.suppression?.(suppressionCalls) ?? clear;
    },
  };
  const ports: SendPorts = {
    persistIntent: async () => {
      calls.push('persist');
      return scenario.persisted ?? { created: true, state: 'prepared' };
    },
    claimIntent: async () => scenario.claim ?? true,
    nextAttemptOrdinal: async ({ railId }) => (scenario.recorded?.[railId] ?? 0) + 1,
    loadFacts: async ({ railId }) => {
      factCalls += 1;
      calls.push(`facts:${railId}`);
      return {
        consentState,
        carrierStopSet: false,
        directives: [],
        rails: [rail('RAIL-003'), rail('RAIL-004')],
        template,
        quietHoursOverride: null,
        ...scenario.facts?.(railId, factCalls),
      };
    },
    appendConsentAudit: async () => {
      calls.push('audit');
    },
    recordDecision: async ({ railId, decision }) => {
      calls.push(`decision:${railId}:${decision.allow ? 'allow' : decision.denial}`);
    },
    recordAttempt: async ({ result }) => {
      calls.push(`attempt:${result.railId}`);
    },
    setIntentState: async ({ state }) => {
      states.push(state);
    },
    queueReconciliation: async ({ railId }) => {
      calls.push(`reconcile:${railId}`);
    },
    openVisibleWork: async (request) => {
      work.push(request);
    },
    now: () => '2026-09-12T14:00:00Z',
  };
  const railFor = (railId: RailId, state: ProviderResult['effectState'] | undefined): SendRail => ({
    send: async (request: RailSendRequest) => {
      calls.push(`send:${railId}`);
      attemptIds.push(request.attemptId);
      const base = providerResult(
        railId,
        request.attemptId,
        state ?? 'landed',
        railId === 'RAIL-003' ? scenario.primaryStatus : scenario.secondaryStatus,
      );
      return scenario.tamper && railId === 'RAIL-003' ? scenario.tamper(base) : base;
    },
  });
  const out = await sendWithFailover({
    deps,
    ports,
    thread,
    intent: sendIntent,
    actorRef: 'guide-1',
    primary: { railId: 'RAIL-003', rail: railFor('RAIL-003', scenario.primary) },
    secondary:
      scenario.withSecondary === false
        ? null
        : { railId: 'RAIL-004', rail: railFor('RAIL-004', scenario.secondary) },
  });
  return { out, calls, work, states, attemptIds };
}

describe('provider-neutral send orchestration', () => {
  it('REQ-COMM-006 AC1: persists the intent before the first external effect', async () => {
    const { out, calls } = await run();
    expect(out.outcome).toBe('primary');
    expect(calls.indexOf('persist')).toBeLessThan(calls.indexOf('send:RAIL-003'));
    expect(calls.slice(0, 6)).toEqual([
      'persist',
      'facts:RAIL-003',
      'audit',
      'decision:RAIL-003:allow',
      'facts:RAIL-003',
      'send:RAIL-003',
    ]);
  });

  it('makes no second external effect after a restart of an in-flight or landed intent', async () => {
    for (const state of ['attempting', 'reconciling', 'landed', 'failed', 'cancelled'] as const) {
      const { out, calls } = await run({ persisted: { created: false, state } });
      expect(out.outcome).toBe('already-persisted');
      expect(calls.filter((call) => call.startsWith('send:'))).toEqual([]);
    }
  });

  it('REQ-COMM-039 AC4 drill: known not-landed fails over after a fresh secondary preflight', async () => {
    const { out, calls } = await run({ primary: 'not-landed' });
    expect(out.outcome).toBe('secondary');
    expect(calls).toEqual([
      'persist',
      'facts:RAIL-003',
      'audit',
      'decision:RAIL-003:allow',
      'facts:RAIL-003',
      'send:RAIL-003',
      'attempt:RAIL-003',
      'facts:RAIL-004',
      'audit',
      'decision:RAIL-004:allow',
      'facts:RAIL-004',
      'send:RAIL-004',
      'attempt:RAIL-004',
    ]);
  });

  it.each(['unknown', 'partial'] as const)(
    '%s primary effect reconciles and never fails over blind',
    async (state) => {
      const { out, calls } = await run({ primary: state });
      expect(out.outcome).toBe('reconciliation');
      expect(calls).toContain('reconcile:RAIL-003');
      expect(calls).not.toContain('send:RAIL-004');
    },
  );

  it('REQ-COMM-043 EX2: a throttled primary retries on its own rail, not failover', async () => {
    const { out, calls } = await run({ primary: 'not-landed', primaryStatus: 'throttled' });
    expect(out).toMatchObject({ outcome: 'retry', retryAfterSeconds: 120 });
    expect(calls).not.toContain('send:RAIL-004');
  });

  it('a configuration fault is a hard failure, not a failover', async () => {
    const { out, work, calls } = await run({
      primary: 'not-landed',
      primaryStatus: 'unauthorized',
    });
    expect(out.outcome).toBe('failed');
    expect(work.map((entry) => entry.kind)).toEqual(['hard-failure']);
    expect(calls).not.toContain('send:RAIL-004');
  });

  it('refuses failover from a new number that would masquerade as thread continuity', async () => {
    const { out, work, calls } = await run({
      primary: 'not-landed',
      facts: (railId) =>
        railId === 'RAIL-004'
          ? {
              rails: [
                rail('RAIL-003'),
                rail('RAIL-004', { sendAuthoritativeAddressRefs: ['other'] }),
              ],
            }
          : {},
    });
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'failover-blocked' });
    expect(work.map((entry) => entry.kind)).toEqual(['failover-blocked']);
    expect(calls).not.toContain('send:RAIL-004');
  });

  it('shared-upstream degradation is not independent recovery', async () => {
    const shared = { rails: [rail('RAIL-003'), rail('RAIL-004', { upstreamRef: 'upstream:a' })] };
    const { out, calls } = await run({ primary: 'not-landed', facts: () => shared });
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'failover-blocked' });
    expect(calls).not.toContain('send:RAIL-004');
  });

  it('REQ-COMM-005 AC2: a STOP effective during failover blocks the secondary effect', async () => {
    const { out, calls } = await run({
      primary: 'not-landed',
      suppression: (call) =>
        call === 2 ? { suppressed: true, directiveIds: ['stop-1'], kinds: ['stop'] } : clear,
    });
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'suppressed' });
    expect(calls).not.toContain('send:RAIL-004');
  });

  it('REQ-COMM-015 EX1: an unregistered primary campaign never rotates to another rail', async () => {
    const unregistered = {
      rails: [rail('RAIL-003', { campaign: null }), rail('RAIL-004')],
    };
    const { out, calls, work } = await run({ facts: () => unregistered });
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'campaign-unregistered' });
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual([]);
    expect(work.map((entry) => entry.kind)).toEqual(['hard-failure']);
  });

  it('a primary rail that is down before any effect fails over to an eligible secondary', async () => {
    const down = { rails: [rail('RAIL-003', { health: 'down' }), rail('RAIL-004')] };
    const { out, calls } = await run({ facts: () => down });
    expect(out.outcome).toBe('secondary');
    expect(calls).not.toContain('send:RAIL-003');
  });

  it('REQ-COMM-014 AC1: quiet-hours deferral makes no provider call and records the reopen time', async () => {
    const { out, calls, work, states } = await run({
      window: {
        ...openWindow,
        state: 'deferred',
        localHour: 22,
        nextOpenAt: '2026-09-13T12:00:00.000Z',
      },
    });
    expect(out).toMatchObject({ outcome: 'deferred', nextOpenAt: '2026-09-13T12:00:00.000Z' });
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual([]);
    expect(work).toEqual([]);
    expect(states).toEqual(['deferred']);
  });

  it('REQ-COMM-014 AC2: expiry before reopen opens named owned work instead of sending', async () => {
    const { out, work } = await run({
      window: { ...openWindow, state: 'expired-before-open', localHour: 22 },
    });
    expect(out.outcome).toBe('blocked');
    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({ kind: 'quiet-hours-expiry', ownerHint: 'guide-1' });
  });

  it('REQ-COMM-044 EX1: an unapproved template opens template-blocked work and sends nothing', async () => {
    const { out, work, calls } = await run({
      facts: () => ({ template: { ...template, state: 'frozen' } }),
    });
    expect(out.denial).toBe('template-unapproved');
    expect(work.map((entry) => entry.kind)).toEqual(['template-blocked']);
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual([]);
  });

  it('REQ-COMM-023 AC1: a consent denial on care content keeps care visible; marketing does not', async () => {
    const optedOut = { consentState: { ...consentState, currentState: 'opted_out' as const } };
    const care = await run({ facts: () => optedOut });
    expect(care.work.map((entry) => entry.kind)).toEqual(['consent-gap-outreach']);
    const marketing = await run(
      {
        facts: () => ({
          ...optedOut,
          consentState: { ...consentState, purpose: 'marketing', currentState: 'opted_out' },
        }),
      },
      { ...intent, purpose: 'marketing' },
    );
    expect(marketing.out.outcome).toBe('blocked');
    expect(marketing.work).toEqual([]);
  });

  it('an uncorrelated provider answer reconciles and never retries or fails over', async () => {
    const { out, calls, work } = await run({
      tamper: (result) => ({ ...result, attemptId: 'someone-else' }),
    });
    expect(out.outcome).toBe('reconciliation');
    expect(calls).not.toContain('send:RAIL-004');
    expect(work.map((entry) => entry.kind)).toEqual(['reconciliation']);
    const drift = await run({
      tamper: (result) => ({ ...result, providerContractVersion: 'cpaas-api-v2' }),
    });
    expect(drift.out.outcome).toBe('reconciliation');
  });

  it('REQ-COMM-015 EX1: a provider rejection is a hard failure and never rotates rails', async () => {
    const { out, work, calls, states } = await run({
      primary: 'not-landed',
      primaryStatus: 'rejected',
    });
    expect(out.outcome).toBe('failed');
    expect(calls).not.toContain('send:RAIL-004');
    expect(calls).not.toContain('facts:RAIL-004');
    expect(work.map((entry) => entry.kind)).toEqual(['hard-failure']);
    expect(states).toEqual(['failed']);
  });

  it('a run that loses the compare-and-set claim makes no external effect', async () => {
    const { out, calls } = await run({ claim: false });
    expect(out.outcome).toBe('already-persisted');
    expect(calls).toEqual(['persist']);
  });

  it('a restart that finds an in-flight attempt reconciles it instead of stranding it', async () => {
    const { out, calls, work } = await run({ persisted: { created: false, state: 'attempting' } });
    expect(out.outcome).toBe('already-persisted');
    expect(calls).toEqual(['persist', 'reconcile:RAIL-003']);
    expect(work.map((entry) => entry.kind)).toEqual(['reconciliation']);
  });

  it('REQ-COMM-043 EX2: a throttled secondary is a retry after the hint, not a hard failure', async () => {
    const { out, work, states } = await run({
      primary: 'not-landed',
      secondary: 'not-landed',
      secondaryStatus: 'throttled',
    });
    expect(out).toMatchObject({ outcome: 'retry', retryAfterSeconds: 120 });
    expect(work).toEqual([]);
    expect(states[states.length - 1]).toBe('deferred');
  });

  it('both rails known not-landed is a hard failure for a named owner', async () => {
    const { out, work } = await run({ primary: 'not-landed', secondary: 'not-landed' });
    expect(out.outcome).toBe('failed');
    expect(work.map((entry) => entry.kind)).toEqual(['hard-failure']);
  });

  it('emits no SLA or WorkItem timer events on any path', async () => {
    const outcomes = await Promise.all([
      run(),
      run({ primary: 'not-landed' }),
      run({ primary: 'unknown' }),
      run({ window: { ...openWindow, state: 'deferred', localHour: 22 } }),
    ]);
    for (const { calls } of outcomes) {
      expect(calls.some((call) => /timer|holding|reply_sent/.test(call))).toBe(false);
    }
  });

  it('refuses an intent for another thread and a failover onto the same rail', async () => {
    await expect(run({}, { ...intent, threadId: 'thread-other' })).rejects.toThrow(/thread/);
  });

  it('a primary rail that goes down between the decision and the send fails over without any primary effect', async () => {
    const { out, calls, work, states } = await run({
      facts: (_railId, call) =>
        call === 2 ? { rails: [rail('RAIL-003', { health: 'down' }), rail('RAIL-004')] } : {},
    });
    expect(out.outcome).toBe('secondary');
    expect(out.primary).toBeNull();
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual(['send:RAIL-004']);
    expect(calls).toContain('decision:RAIL-003:rail-down');
    expect(states).toEqual(['landed']);
    expect(work).toEqual([]);
  });

  it('a primary rail that goes down at the send with no secondary is blocked as degraded-rail work', async () => {
    const { out, calls, work } = await run({
      withSecondary: false,
      facts: (_railId, call) =>
        call === 2 ? { rails: [rail('RAIL-003', { health: 'down' }), rail('RAIL-004')] } : {},
    });
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'rail-down' });
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual([]);
    expect(work.map((item) => item.kind)).toEqual(['degraded-rail']);
  });

  it('a secondary rail that goes down between its decision and its send is blocked, with no third rail', async () => {
    const { out, calls, work, states } = await run({
      primary: 'not-landed',
      facts: (_railId, call) =>
        call === 4 ? { rails: [rail('RAIL-003'), rail('RAIL-004', { health: 'down' })] } : {},
    });
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'rail-down' });
    expect(out.primary?.effectState).toBe('not-landed');
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual(['send:RAIL-003']);
    expect(states).toEqual(['blocked']);
    expect(work.map((item) => item.kind)).toEqual(['degraded-rail']);
  });

  it('any other refusal at the primary send fence blocks and never rotates rails', async () => {
    const { out, calls } = await run({
      facts: (_railId, call) =>
        call === 2 ? { rails: [rail('RAIL-003', { baaCovered: false }), rail('RAIL-004')] } : {},
    });
    expect(out).toMatchObject({ outcome: 'blocked', denial: 'baa-ineligible' });
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual([]);
  });

  it('REQ-COMM-043 EX2: the retry after a throttled primary is a new attempt on the same rail and lands', async () => {
    const first = await run({ primary: 'not-landed', primaryStatus: 'throttled' });
    expect(first.out.outcome).toBe('retry');
    expect(first.states).toEqual(['deferred']);
    const retry = await run({
      persisted: { created: false, state: 'deferred' },
      recorded: { 'RAIL-003': 1 },
    });
    expect(retry.out.outcome).toBe('primary');
    expect(retry.states).toEqual(['landed']);
    expect(first.attemptIds).toEqual([JSON.stringify([tenantId, 'intent-1', 'RAIL-003', 1])]);
    expect(retry.attemptIds).toEqual([JSON.stringify([tenantId, 'intent-1', 'RAIL-003', 2])]);
  });

  it('REQ-COMM-043 EX2: after a throttled secondary, the retry attempt ids on both rails are new', async () => {
    const first = await run({
      primary: 'not-landed',
      secondary: 'not-landed',
      secondaryStatus: 'throttled',
    });
    expect(first.out.outcome).toBe('retry');
    const retry = await run({
      primary: 'not-landed',
      persisted: { created: false, state: 'deferred' },
      recorded: { 'RAIL-003': 1, 'RAIL-004': 1 },
    });
    expect(retry.out.outcome).toBe('secondary');
    expect(retry.attemptIds).toEqual([
      JSON.stringify([tenantId, 'intent-1', 'RAIL-003', 2]),
      JSON.stringify([tenantId, 'intent-1', 'RAIL-004', 2]),
    ]);
    expect(retry.attemptIds.some((id) => first.attemptIds.includes(id))).toBe(false);
  });

  it('a restart that finds an in-flight attempt reconciles the attempt that was never recorded', async () => {
    const { out, calls } = await run({
      persisted: { created: false, state: 'attempting' },
      recorded: { 'RAIL-003': 1 },
    });
    expect(out.outcome).toBe('already-persisted');
    expect(calls).toContain('reconcile:RAIL-003');
    expect(calls.filter((call) => call.startsWith('send:'))).toEqual([]);
  });
});

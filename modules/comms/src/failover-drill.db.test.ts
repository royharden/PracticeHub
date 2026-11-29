/**
 * WP-044 second-rail failover drill on a prepared database.
 *
 * The real orchestrator, preflight, quiet-hours and suppression evaluators and the real
 * 0078 store run against PostgreSQL as the application role. The second rail is the real
 * RAIL-004 adapter client (`@practicehub/cpaas-b`) over a scripted transport, because the
 * vendor simulator has no RAIL-004 yet. The primary rail is a double that answers with the
 * pinned RAIL-003 contract. Consent, directives, decisions, reconciliation and visible work
 * have no table yet and are held in memory.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import type { ConsentAuditInput, ConsentStateRow } from '@practicehub/consent';
import { CPAAS_B_CONTRACT_VERSION, CpaasBSimClient } from '@practicehub/cpaas-b';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { AUTO_ACK_REPLY_WINDOW_SECONDS } from './preflight.js';
import { evaluateSendWindow } from './quiet-hours.js';
import {
  sendWithFailover,
  type RailSendRequest,
  type SendPorts,
  type SendRail,
} from './send-orchestrator.js';
import {
  claimIntent,
  nextAttemptOrdinal,
  loadIntentView,
  persistIntent,
  recordAttempt,
  setIntentState,
} from './store-v2.js';
import { evaluateSuppression } from './suppression.js';
import { AFTER_HOURS_ROUTINE_ACK, sha256Hex } from './template-policy.js';
import type { ThreadV2 } from './thread-v2.js';
import {
  railContracts,
  type ApprovedTemplate,
  type PreflightDecision,
  type ProviderResult,
  type RailEligibility,
  type RailId,
  type SendIntent,
  type SuppressionDirective,
  type VisibleWorkRequest,
} from './v2-contract.js';

const host = process.env['PRACTICEHUB_DB_HOST'];
const port = Number(process.env['PRACTICEHUB_DB_PORT']);
if (
  !host ||
  !['127.0.0.1', '::1'].includes(host) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
)
  throw new Error('Explicit prepared loopback endpoint required');
const connect = (user: string, password: string) =>
  new Client({ host, port, database: 'practicehub', user, password });
const owner = connect('practicehub', 'practicehub_synthetic_local');
const app = connect('practicehub_app', 'practicehub_app_synthetic_local');

const tenantId = 'northwind-synthetic';
const prefix = `drill-${randomUUID()}`;
const personRef = `${prefix}-person`;
const endpointRef = `synthetic-phone:${prefix}`;
const owningAddressRef = 'synthetic-number:northwind-main';
const ownedThreads = new Set<string>();

// 2026-09-12 is in daylight time in America/New_York (UTC-4).
const MORNING = '2026-09-12T14:00:00Z'; // 10:00 local
const LAST_OPEN_MINUTE = '2026-09-13T00:59:00Z'; // 20:59 local
const CLOSE = '2026-09-13T01:00:00Z'; // 21:00 local
const NEXT_OPEN = '2026-09-13T12:00:00Z'; // 08:00 local

beforeAll(async () => {
  await owner.connect();
  await app.connect();
});

afterAll(async () => {
  await app.end();
  await owner.end();
});

afterEach(async () => {
  await app.query('ROLLBACK').catch(() => undefined);
  for (const threadId of ownedThreads) {
    await owner.query(
      `DELETE FROM comms.send_attempt a USING comms.send_intent i
        WHERE a.tenant_id = i.tenant_id AND a.idempotency_key = i.idempotency_key
          AND i.tenant_id = $1 AND i.thread_id = $2`,
      [tenantId, threadId],
    );
    await owner.query('DELETE FROM comms.send_intent WHERE tenant_id = $1 AND thread_id = $2', [
      tenantId,
      threadId,
    ]);
    await owner.query('DELETE FROM comms.thread WHERE tenant_id = $1 AND thread_id = $2', [
      tenantId,
      threadId,
    ]);
    ownedThreads.delete(threadId);
  }
});

async function seedThread(name: string): Promise<ThreadV2> {
  const threadId = `${prefix}-${name}`;
  await owner.query(
    `INSERT INTO comms.thread
       (tenant_id, thread_id, person_ref, work_item_ref, channel, purpose, owner_ref, escalated,
        status, synthetic, endpoint_ref, identity_posture, owning_address_ref, authority_epoch)
     VALUES ($1,$2,$3,'work-drill','sms','treatment','guide-1',false,'open',true,$4,'matched',$5,1)`,
    [tenantId, threadId, personRef, endpointRef, owningAddressRef],
  );
  ownedThreads.add(threadId);
  return {
    tenantId,
    threadId,
    personRef,
    workItemId: 'work-drill',
    channel: 'sms',
    purpose: 'treatment',
    ownerRef: 'guide-1',
    escalated: false,
    status: 'open',
    messages: [],
    resolutionDisposition: null,
    resolutionEvidenceRef: null,
    endpointRef,
    identityPosture: 'matched',
    subjectRef: personRef,
    actorRef: personRef,
    proxyAuthorityRef: null,
    owningAddressRef,
    authorityEpoch: 1,
    historyCompleteness: 'complete',
    historyEvidenceRef: null,
  };
}

const careUpdate = 'Your care team has an update. Sign in to the portal to read it.';
const careTemplate: ApprovedTemplate = {
  templateRef: 'template:lab-ready',
  version: 'v1',
  state: 'approved',
  channels: ['sms'],
  purposes: ['treatment'],
  content: careUpdate,
  contentSha256: sha256Hex(careUpdate),
  mergeFields: [],
  approvedBy: ['compliance-privacy-officer', 'practice-manager'],
  approvedAt: '2026-09-01T00:00:00Z',
  synthetic: true,
};

function intentFor(
  thread: ThreadV2,
  template: ApprovedTemplate = careTemplate,
  overrides: Partial<SendIntent> = {},
): SendIntent {
  return {
    tenantId,
    threadId: thread.threadId,
    messageId: `m-${randomUUID()}`,
    intentSeq: randomBytes(6).readUIntBE(0, 6) + 1,
    idempotencyKey: `${thread.threadId}-intent`,
    personRef,
    endpointRef,
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    payloadRef: 'payload:drill',
    templateRef: template.templateRef,
    templateVersion: template.version,
    owningAddressRef,
    authorityEpoch: 1,
    requestedAt: MORNING,
    expiresAt: null,
    ...overrides,
  };
}

const optedIn: ConsentStateRow = {
  tenantId,
  personRef,
  scopeKey: 'communication|channel=sms|purpose=treatment',
  scopeType: 'communication',
  channel: 'sms',
  purpose: 'treatment',
  currentState: 'opted_in',
  effectiveAt: '2026-09-01T00:00:00Z',
  lastEventId: 'drill-consent-1',
  quietHoursTz: 'America/New_York',
  jurisdiction: 'virtual',
  synthetic: true,
};

function eligibility(railId: RailId): RailEligibility {
  return {
    railId,
    baaCovered: true,
    campaign: {
      state: 'registered',
      registryVersion: 'synthetic-10dlc-registry-v1',
      campaignRef: 'campaign:care-updates',
      purposes: ['treatment', 'operations'],
    },
    sendAuthoritativeAddressRefs: [owningAddressRef],
    health: 'healthy',
    upstreamRef: railId === 'RAIL-003' ? 'upstream:a' : 'upstream:b',
  };
}

function answer(
  railId: RailId,
  request: RailSendRequest,
  outcome: 'landed' | 'not-landed' | 'throttled',
): ProviderResult {
  const effectState = outcome === 'landed' ? 'landed' : 'not-landed';
  return {
    providerClass: railContracts[railId].providerClass,
    providerContractVersion: railContracts[railId].contractVersion,
    railId,
    attemptId: request.attemptId,
    effectKey: `effect:${request.attemptId}`,
    receiptRef: null,
    status:
      outcome === 'landed' ? 'accepted' : outcome === 'throttled' ? 'throttled' : 'unavailable',
    effectState,
    requiresReconciliation: false,
    retryAfterSeconds: outcome === 'throttled' ? 120 : null,
    synthetic: true,
  };
}

/** The mutable synthetic world one drill runs in. */
function world(thread: ThreadV2, start: string) {
  const state = {
    clock: start,
    consent: optedIn as ConsentStateRow | null,
    directives: [] as SuppressionDirective[],
    template: careTemplate,
    primaryOutcome: 'not-landed' as 'landed' | 'not-landed' | 'throttled',
    /** Runs while the primary rail is answering. */
    duringPrimary: (): void => undefined,
  };
  const requests: { railId: RailId; request: RailSendRequest }[] = [];
  const audits: ConsentAuditInput[] = [];
  const decisions: { railId: RailId; decision: PreflightDecision }[] = [];
  const work: VisibleWorkRequest[] = [];
  const reconciliations: string[] = [];
  const key = (intent: SendIntent) => ({
    tenantId: intent.tenantId,
    idempotencyKey: intent.idempotencyKey,
  });
  const ports: SendPorts = {
    persistIntent: (intent) => persistIntent(app, intent),
    claimIntent: (intent) => claimIntent(app, key(intent)),
    nextAttemptOrdinal: ({ intent, railId }) => nextAttemptOrdinal(app, { ...key(intent), railId }),
    loadFacts: () =>
      Promise.resolve({
        consentState: state.consent,
        carrierStopSet: false,
        directives: state.directives,
        rails: [eligibility('RAIL-003'), eligibility('RAIL-004')],
        template: state.template,
        quietHoursOverride: null,
      }),
    appendConsentAudit: (audit) => {
      audits.push(audit);
      return Promise.resolve();
    },
    recordDecision: ({ railId, decision }) => {
      decisions.push({ railId, decision });
      return Promise.resolve();
    },
    recordAttempt: async (input) => {
      await recordAttempt(app, input);
    },
    setIntentState: async ({ intent, state: next, reason }) => {
      await setIntentState(app, { ...key(intent), state: next, reason });
    },
    queueReconciliation: ({ attemptId }) => {
      reconciliations.push(attemptId);
      return Promise.resolve();
    },
    openVisibleWork: (request) => {
      work.push(request);
      return Promise.resolve();
    },
    now: () => state.clock,
  };
  /** What reached the second provider's wire. */
  const wire: { path: string; body: Readonly<Record<string, unknown>> }[] = [];
  const secondProvider = new CpaasBSimClient({
    post: (path, body) => {
      wire.push({ path, body });
      return Promise.resolve({
        synthetic: true,
        response: {
          railId: 'RAIL-004',
          operation: 'send-message',
          idempotencyKey: body['idempotencyKey'],
          vendorVersion: CPAAS_B_CONTRACT_VERSION,
          effectKey: `effect:rail-004:${String(wire.length)}`,
          receiptRef: `receipt:rail-004:${String(wire.length)}`,
          status: 'accepted',
          effectState: 'landed',
          requiresReconciliation: false,
          retryAfterSeconds: null,
          synthetic: true,
        },
      });
    },
    get: () => Promise.resolve({ synthetic: true, receipts: [] }),
  });
  const primaryRail: SendRail = {
    send: (request) => {
      requests.push({ railId: 'RAIL-003', request });
      state.duringPrimary();
      return Promise.resolve(answer('RAIL-003', request, state.primaryOutcome));
    },
  };
  // Typed as SendRail so the compiler holds the adapter's result to ProviderResult.
  const secondRail: SendRail = {
    send: (request) => {
      requests.push({ railId: 'RAIL-004', request });
      return secondProvider.send(request);
    },
  };
  /** One orchestrator run as one committed application-role transaction. */
  const run = async (
    intent: SendIntent,
    autoAckReply: { readonly inboundReceivedAt: string } | null = null,
  ) => {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('practicehub.tenant_id', $1, true)`, [tenantId]);
    const out = await sendWithFailover({
      deps: { evaluateSendWindow, evaluateSuppression },
      ports,
      thread,
      intent,
      actorRef: 'guide-1',
      primary: { railId: 'RAIL-003', rail: primaryRail },
      secondary: { railId: 'RAIL-004', rail: secondRail },
      autoAckReply,
    });
    await app.query('COMMIT');
    return out;
  };
  return { state, run, requests, wire, audits, decisions, work, reconciliations };
}

async function stored(intent: SendIntent) {
  const row = await owner.query(
    `SELECT thread_id, message_id, state, state_reason FROM comms.send_intent
      WHERE tenant_id = $1 AND idempotency_key = $2`,
    [tenantId, intent.idempotencyKey],
  );
  const attempts = await owner.query(
    `SELECT rail_id, provider_status, effect_state FROM comms.send_attempt
      WHERE tenant_id = $1 AND idempotency_key = $2 ORDER BY rail_id`,
    [tenantId, intent.idempotencyKey],
  );
  const intents = await owner.query(
    'SELECT count(*)::int AS n FROM comms.send_intent WHERE tenant_id = $1 AND thread_id = $2',
    [tenantId, intent.threadId],
  );
  return {
    intent: row.rows[0] as Record<string, unknown> | undefined,
    attempts: attempts.rows.map(
      (attempt) =>
        `${String(attempt['rail_id'])}:${String(attempt['provider_status'])}:${String(attempt['effect_state'])}`,
    ),
    intentCount: Number(intents.rows[0]?.['n']),
  };
}

const railsCalled = (w: ReturnType<typeof world>) => w.requests.map((entry) => entry.railId);

describe('WP-044 second-rail failover drill (prepared database)', () => {
  it('primary known not-landed: the same message lands on the second rail, on the same thread, address and consent', async () => {
    const thread = await seedThread('failover');
    const intent = intentFor(thread);
    const w = world(thread, MORNING);

    const out = await w.run(intent);

    expect(out.outcome).toBe('secondary');
    expect(railsCalled(w)).toEqual(['RAIL-003', 'RAIL-004']);
    // Thread continuity: both rails were asked to send the same message for the same thread
    // from the same owning address under the same authority epoch and template version.
    const [first, second] = w.requests.map((entry) => entry.request);
    expect(second).toMatchObject({
      tenantId,
      threadId: thread.threadId,
      messageId: intent.messageId,
      payloadRef: intent.payloadRef,
      templateRef: intent.templateRef,
      templateVersion: intent.templateVersion,
      owningAddressRef,
      authorityEpoch: 1,
    });
    expect({ ...second, attemptId: first?.attemptId }).toEqual(first);
    expect(second?.attemptId).not.toBe(first?.attemptId);
    // The adapter put exactly one request on the second provider's wire, for this thread,
    // from the same owning address and authority epoch.
    expect(w.wire.map((entry) => entry.path)).toEqual(['/rails/RAIL-004/send-message']);
    expect(w.wire[0]?.body).toMatchObject({
      payloadRef: intent.payloadRef,
      payload: {
        threadRef: JSON.stringify([tenantId, thread.threadId]),
        owningAddressRef,
        authorityEpoch: 1,
      },
      synthetic: true,
    });
    // Consent: decided and audited again for the second rail at its own attempt.
    expect(w.audits.map((audit) => audit.decision)).toEqual(['allow', 'allow']);
    expect(w.decisions.map((entry) => `${entry.railId}:${String(entry.decision.allow)}`)).toEqual([
      'RAIL-003:true',
      'RAIL-004:true',
    ]);
    // The database holds one intent on the thread and one attempt per rail.
    const db = await stored(intent);
    expect(db.intentCount).toBe(1);
    expect(db.intent).toMatchObject({
      thread_id: thread.threadId,
      message_id: intent.messageId,
      state: 'landed',
      state_reason: 'landed on RAIL-004',
    });
    expect(db.attempts).toEqual(['RAIL-003:unavailable:not-landed', 'RAIL-004:accepted:landed']);
    await app.query('BEGIN');
    await app.query(`SELECT set_config('practicehub.tenant_id', $1, true)`, [tenantId]);
    const view = await loadIntentView(app, { intent, plannedUnsentAttemptIds: [] });
    await app.query('COMMIT');
    expect(view.state).toBe('landed');
    expect(w.work).toEqual([]);

    // A replay after the failover makes no further provider call on either rail.
    const replay = await w.run(intent);
    expect(replay.outcome).toBe('already-persisted');
    expect(railsCalled(w)).toEqual(['RAIL-003', 'RAIL-004']);
    expect((await stored(intent)).attempts).toHaveLength(2);
  });

  it('a STOP that takes effect while the primary is failing blocks the second rail', async () => {
    const thread = await seedThread('stop');
    const intent = intentFor(thread);
    const w = world(thread, MORNING);
    w.state.duringPrimary = () => {
      w.state.directives = [
        {
          kind: 'stop',
          directiveId: 'drill-stop-1',
          tenantId,
          personRef,
          endpointRef,
          channel: 'sms',
          purpose: 'all',
          effectiveAt: MORNING,
          evidenceRef: 'synthetic:inbound-stop',
          policyVersion: 'drill-stop-v1',
        },
      ];
    };

    const out = await w.run(intent);

    expect(out).toMatchObject({ outcome: 'blocked', denial: 'suppressed' });
    expect(railsCalled(w)).toEqual(['RAIL-003']);
    const db = await stored(intent);
    expect(db.intent).toMatchObject({ state: 'blocked', state_reason: 'suppressed' });
    expect(db.attempts).toEqual(['RAIL-003:unavailable:not-landed']);
    // A blocked care message is owned work for a named person, not a silent drop.
    expect(w.work.map((item) => [item.kind, item.ownerHint, item.evidenceRefs])).toEqual([
      ['consent-gap-outreach', 'guide-1', ['drill-stop-1']],
    ]);
  });

  it('consent revoked while the primary is failing blocks the second rail with an audited refusal', async () => {
    const thread = await seedThread('revoked');
    const intent = intentFor(thread);
    const w = world(thread, MORNING);
    w.state.duringPrimary = () => {
      w.state.consent = { ...optedIn, currentState: 'opted_out', lastEventId: 'drill-revoke-1' };
    };

    const out = await w.run(intent);

    expect(out).toMatchObject({ outcome: 'blocked', denial: 'consent-denied' });
    expect(railsCalled(w)).toEqual(['RAIL-003']);
    expect(w.audits.map((audit) => audit.decision)).toEqual(['allow', 'deny']);
    const db = await stored(intent);
    expect(db.intent).toMatchObject({ state: 'blocked', state_reason: 'consent-denied' });
    expect(db.attempts).toEqual(['RAIL-003:unavailable:not-landed']);
  });

  it('a failover that reaches the second rail at 21:00 local is deferred to 08:00 with no call to it', async () => {
    const thread = await seedThread('late-failover');
    const intent = intentFor(thread);
    const w = world(thread, LAST_OPEN_MINUTE);
    w.state.duringPrimary = () => {
      w.state.clock = CLOSE;
    };

    const late = await w.run(intent);

    expect(late).toMatchObject({
      outcome: 'deferred',
      denial: 'quiet-hours-deferred',
      nextOpenAt: NEXT_OPEN,
    });
    expect(railsCalled(w)).toEqual(['RAIL-003']);
    expect((await stored(intent)).intent).toMatchObject({ state: 'deferred' });
  });
});

describe('WP-044 retry after a throttled answer (prepared database)', () => {
  it('REQ-COMM-043 EX2: the retry is a new attempt row on the same rail, the store accepts it, and the intent lands', async () => {
    const thread = await seedThread('throttled');
    const intent = intentFor(thread);
    const w = world(thread, MORNING);
    w.state.primaryOutcome = 'throttled';

    const first = await w.run(intent);
    expect(first).toMatchObject({ outcome: 'retry', retryAfterSeconds: 120 });
    expect(await stored(intent)).toMatchObject({
      intent: { state: 'deferred', state_reason: 'throttled' },
      attempts: ['RAIL-003:throttled:not-landed'],
    });

    w.state.primaryOutcome = 'landed';
    w.state.clock = '2026-09-12T14:02:00Z';
    const retry = await w.run(intent);
    expect(retry.outcome).toBe('primary');
    const ids = w.requests.map((entry) => entry.request.attemptId);
    expect(ids).toEqual([
      JSON.stringify([tenantId, intent.idempotencyKey, 'RAIL-003', 1]),
      JSON.stringify([tenantId, intent.idempotencyKey, 'RAIL-003', 2]),
    ]);
    const rows = await owner.query(
      `SELECT attempt_id, provider_status FROM comms.send_attempt
        WHERE tenant_id = $1 AND idempotency_key = $2 ORDER BY occurred_at, attempt_id`,
      [tenantId, intent.idempotencyKey],
    );
    expect(rows.rows.map((row) => [row['attempt_id'], row['provider_status']])).toEqual([
      [ids[0], 'throttled'],
      [ids[1], 'accepted'],
    ]);
    expect((await stored(intent)).intent).toMatchObject({ state: 'landed' });
  });
});

describe('WP-044 quiet hours on the send path (prepared database)', () => {
  it('20:59 local sends; 21:00 local makes no provider call, is stored deferred, and sends once at 08:00', async () => {
    const open = await seedThread('quiet-open');
    const openIntent = intentFor(open);
    const before = world(open, LAST_OPEN_MINUTE);
    before.state.primaryOutcome = 'landed';
    expect((await before.run(openIntent)).outcome).toBe('primary');
    expect(railsCalled(before)).toEqual(['RAIL-003']);

    const closed = await seedThread('quiet-closed');
    const intent = intentFor(closed);
    const w = world(closed, CLOSE);
    w.state.primaryOutcome = 'landed';

    const deferred = await w.run(intent);
    expect(deferred).toMatchObject({
      outcome: 'deferred',
      denial: 'quiet-hours-deferred',
      nextOpenAt: NEXT_OPEN,
    });
    expect(railsCalled(w)).toEqual([]);
    expect(await stored(intent)).toMatchObject({
      intent: { state: 'deferred', state_reason: 'quiet-hours-deferred' },
      attempts: [],
    });

    // One minute before the window reopens it is still deferred.
    w.state.clock = '2026-09-13T11:59:00Z';
    expect((await w.run(intent)).outcome).toBe('deferred');
    expect(railsCalled(w)).toEqual([]);

    w.state.clock = NEXT_OPEN;
    expect((await w.run(intent)).outcome).toBe('primary');
    expect(railsCalled(w)).toEqual(['RAIL-003']);
    expect(await stored(intent)).toMatchObject({
      intent: { state: 'landed' },
      attempts: ['RAIL-003:accepted:landed'],
      intentCount: 1,
    });
  });

  it('content that expires before 08:00 is not sent late: it becomes owned quiet-hours work', async () => {
    const thread = await seedThread('quiet-expiry');
    const intent = intentFor(thread, careTemplate, { expiresAt: '2026-09-13T06:00:00Z' });
    const w = world(thread, CLOSE);

    const out = await w.run(intent);

    expect(out).toMatchObject({ outcome: 'blocked', denial: 'expired-before-open' });
    expect(railsCalled(w)).toEqual([]);
    expect((await stored(intent)).intent).toMatchObject({ state: 'blocked' });
    expect(w.work.map((item) => [item.kind, item.ownerHint])).toEqual([
      ['quiet-hours-expiry', 'guide-1'],
    ]);
  });
});

describe('WP-044 auto-acknowledgement on the send path (prepared database)', () => {
  const inboundAt = '2026-09-13T03:00:00Z'; // 23:00 local, outside the window
  const plus = (seconds: number) => new Date(Date.parse(inboundAt) + seconds * 1000).toISOString();

  function ackWorld(thread: ThreadV2, at: string) {
    const w = world(thread, at);
    w.state.template = AFTER_HOURS_ROUTINE_ACK;
    w.state.primaryOutcome = 'landed';
    return w;
  }

  it('the shipped after-hours acknowledgement carries the 911 line and no merge fields', () => {
    expect(AFTER_HOURS_ROUTINE_ACK.content).toMatch(/911/);
    expect(AFTER_HOURS_ROUTINE_ACK.mergeFields).toEqual([]);
    expect(AFTER_HOURS_ROUTINE_ACK.contentSha256).toBe(sha256Hex(AFTER_HOURS_ROUTINE_ACK.content));
  });

  it('answers an inbound at 23:00 local at once, and up to the last second of the reply window', async () => {
    for (const [name, seconds] of [
      ['ack-now', 0],
      ['ack-edge', AUTO_ACK_REPLY_WINDOW_SECONDS],
    ] as const) {
      const thread = await seedThread(name);
      const intent = intentFor(thread, AFTER_HOURS_ROUTINE_ACK);
      const w = ackWorld(thread, plus(seconds));

      const out = await w.run(intent, { inboundReceivedAt: inboundAt });

      expect(out.outcome, name).toBe('primary');
      expect(w.requests.map((entry) => entry.request.templateRef)).toEqual([
        AFTER_HOURS_ROUTINE_ACK.templateRef,
      ]);
      expect(await stored(intent)).toMatchObject({
        intent: { state: 'landed' },
        attempts: ['RAIL-003:accepted:landed'],
      });
    }
  });

  it('one second after the reply window, or with no inbound to answer, the same text waits for 08:00', async () => {
    const cases = [
      ['ack-late', plus(AUTO_ACK_REPLY_WINDOW_SECONDS + 1), { inboundReceivedAt: inboundAt }],
      ['ack-unprompted', inboundAt, null],
    ] as const;
    for (const [name, at, reply] of cases) {
      const thread = await seedThread(name);
      const intent = intentFor(thread, AFTER_HOURS_ROUTINE_ACK);
      const w = ackWorld(thread, at);

      const out = await w.run(intent, reply);

      expect(out, name).toMatchObject({ outcome: 'deferred', denial: 'quiet-hours-deferred' });
      expect(railsCalled(w)).toEqual([]);
      expect((await stored(intent)).attempts).toEqual([]);
    }
  });

  it('the reply window does not carry an ordinary care message past quiet hours', async () => {
    const thread = await seedThread('ack-not-safe');
    const intent = intentFor(thread);
    const w = world(thread, inboundAt);
    w.state.primaryOutcome = 'landed';

    const out = await w.run(intent, { inboundReceivedAt: inboundAt });

    expect(out).toMatchObject({ outcome: 'deferred', denial: 'quiet-hours-deferred' });
    expect(railsCalled(w)).toEqual([]);
  });

  it('a STOP on record blocks the acknowledgement too', async () => {
    const thread = await seedThread('ack-stop');
    const intent = intentFor(thread, AFTER_HOURS_ROUTINE_ACK);
    const w = ackWorld(thread, inboundAt);
    w.state.directives = [
      {
        kind: 'stop',
        directiveId: 'drill-stop-2',
        tenantId,
        personRef,
        endpointRef,
        channel: 'sms',
        purpose: 'all',
        effectiveAt: MORNING,
        evidenceRef: 'synthetic:inbound-stop',
        policyVersion: 'drill-stop-v1',
      },
    ];

    const out = await w.run(intent, { inboundReceivedAt: inboundAt });

    expect(out).toMatchObject({ outcome: 'blocked', denial: 'suppressed' });
    expect(railsCalled(w)).toEqual([]);
  });
});

import { createHash, randomUUID } from 'node:crypto';

import type { AuditEmitInput } from '../../../modules/audit-evidence/src/audit.js';
import { auditInputForAuthorityDecision } from '../../../modules/audit-evidence/src/audit.js';
import {
  sendAccountableMessage,
  type CpaasPort,
} from '../../../modules/comms/src/accountable-message.js';
import { recipientClockReader } from '../../../modules/comms/src/quiet-hours.js';
import {
  appendThreadMessage,
  applyDeliveryReceipt,
  loadThread,
} from '../../../modules/comms/src/thread-store.js';
import type { Thread } from '../../../modules/comms/src/thread.js';
import {
  appendConsentEvent,
  canonicalConsentScopeKey,
  type ConsentStateRow,
} from '../../../modules/consent/src/consent.js';
import type { Queryable } from '../../../modules/events/src/store.js';
import {
  CapabilityDeniedError,
  requireCapability,
  type CapabilityGrant,
} from '../../../modules/platform-core/src/capability.js';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';

/**
 * V1-06 MESSAGES. Front desk reads a patient's SMS thread and sends one of the practice's
 * fixed messages through the Twilio-class simulator. The decision to send belongs to the
 * comms module (`sendAccountableMessage`): consent is decided when the send is queued and read
 * again at the attempt, and a refusal never reaches the rail. This file only binds that logic
 * to the tenant transaction, the thread store and the audit chain.
 */

/** The practice's fixed, PHI-free message texts. The thread stores only the reference. */
export const messageTemplates = {
  'appointment-reminder':
    'Reminder: you have an upcoming appointment. Reply or call the front desk to change it.',
  'appointment-cancelled':
    'Your appointment has been cancelled. Call the front desk to book a new time.',
  'please-call': 'Please call the practice front desk when convenient.',
  'forms-ready': 'Your forms are ready in the member portal.',
} as const;
export type MessageTemplateId = keyof typeof messageTemplates;

/** Patient time zones the consent form offers; quiet hours are judged in this zone. */
export const patientTimeZones = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Pacific/Honolulu',
  'Europe/London',
  'Asia/Kolkata',
  'Asia/Tokyo',
  'Australia/Sydney',
] as const;
export type PatientTimeZone = (typeof patientTimeZones)[number];

const contentPrefix = 'synthetic-template:';
const sendCapability = 'consent.operational';

/** One simulator delivery receipt, already reduced to what the thread store needs. */
export interface MessagesReceipt {
  readonly receiptRef: string;
  readonly effectKey: string;
}

export interface MessagesRail extends CpaasPort {
  /** Every delivery receipt the simulator has emitted and not yet handed over. */
  drainReceipts(): Promise<readonly MessagesReceipt[]>;
}

export interface MessagesDependencies {
  /** Restricted app role, SET LOCAL tenant, one real transaction, rollback on throw. */
  transaction<T>(tenantId: string, operation: (exec: Queryable) => Promise<T>): Promise<T>;
  /** `appendAuditRecord` from the events store, on the caller's transaction. */
  audit(exec: Queryable, input: AuditEmitInput): Promise<unknown>;
  readonly rail: MessagesRail;
  /** Whole-second UTC instant. */
  now(): string;
}

export interface ConsentView {
  readonly state: ConsentStateRow['currentState'] | 'none';
  readonly timeZone: string | null;
}
export interface ThreadSummary {
  readonly threadId: string;
  readonly personRef: string | null;
  readonly purpose: Thread['purpose'];
  readonly status: Thread['status'];
}
export interface MessageView {
  readonly messageId: string;
  readonly direction: 'inbound' | 'outbound';
  readonly text: string;
  readonly occurredAt: string;
  readonly deliveryState: 'unknown' | 'accepted' | 'delivered' | 'failed';
}
export interface RefusalView {
  readonly occurredAt: string;
  readonly reason: string;
}
export interface ThreadView extends ThreadSummary {
  readonly consent: ConsentView;
  readonly messages: readonly MessageView[];
  /** Sends the safeguards refused for this patient, newest first, from the audit chain. */
  readonly refusals: readonly RefusalView[];
}
export interface SendRequest {
  readonly threadId: string;
  readonly requestId: string;
  readonly templateId: MessageTemplateId;
}
export interface SendResult {
  /** `refused`: nothing reached the rail. `failed`: the rail did not accept the message. */
  readonly outcome: 'sent' | 'refused' | 'failed';
  readonly reason: string | null;
  readonly thread: ThreadView;
}
export interface ConsentRequest {
  readonly threadId: string;
  readonly granted: boolean;
  readonly timeZone: PatientTimeZone;
}
/** The connected staff member, from the shell's reloaded session row, never from the request. */
export interface MessagesCaller {
  readonly tenantId: string;
  readonly actorRef: string;
}
export interface MessagesService {
  threads(caller: MessagesCaller): Promise<readonly ThreadSummary[]>;
  thread(caller: MessagesCaller, threadId: string): Promise<ThreadView>;
  send(caller: MessagesCaller, request: SendRequest): Promise<SendResult>;
  consent(caller: MessagesCaller, request: ConsentRequest): Promise<ThreadView>;
}

/** Same codes as the staff journey, so the HTTP boundary maps both alike. */
export class MessagesError extends Error {
  public constructor(
    public readonly code: 'invalid-request' | 'not-found' | 'refused',
    message: string,
  ) {
    super(message);
    this.name = 'MessagesError';
  }
}

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);

function consentRow(row: Record<string, unknown>): ConsentStateRow {
  return {
    tenantId: String(row['tenant_id']),
    personRef: String(row['person_ref']),
    scopeKey: String(row['scope_key']),
    scopeType: 'communication',
    channel: 'sms',
    purpose: String(row['purpose']) as ConsentStateRow['purpose'],
    currentState: String(row['current_state']) as ConsentStateRow['currentState'],
    effectiveAt: iso(row['effective_at']),
    ...(row['expires_at'] === null ? {} : { expiresAt: iso(row['expires_at']) }),
    lastEventId: String(row['last_event_id']),
    quietHoursTz: String(row['quiet_hours_tz']),
    jurisdiction: String(row['jurisdiction']) as ConsentStateRow['jurisdiction'],
    synthetic: true,
  };
}

/** The current folded SMS consent for exactly this thread's person and purpose, or null. */
async function readConsent(
  exec: Queryable,
  thread: Pick<Thread, 'tenantId' | 'personRef' | 'purpose'>,
): Promise<ConsentStateRow | null> {
  if (thread.personRef === null) return null;
  const found = await exec.query(
    `SELECT tenant_id, person_ref, scope_key, purpose, current_state, effective_at, expires_at,
            last_event_id, quiet_hours_tz, jurisdiction
       FROM consent.consent_state
      WHERE tenant_id = $1 AND person_ref = $2 AND scope_key = $3`,
    [
      thread.tenantId,
      thread.personRef,
      canonicalConsentScopeKey({ type: 'communication', channel: 'sms', purpose: thread.purpose }),
    ],
  );
  const row = found.rows[0];
  return row === undefined ? null : consentRow(row);
}

function messageText(contentRef: string): string {
  const id = contentRef.startsWith(contentPrefix) ? contentRef.slice(contentPrefix.length) : '';
  return Object.hasOwn(messageTemplates, id)
    ? messageTemplates[id as MessageTemplateId]
    : 'Message text is not held in this workspace.';
}

export function createMessagesService(deps: MessagesDependencies): MessagesService {
  /** Receipts drained on behalf of a send that has not yet claimed them. */
  const receipts = new Map<string, MessagesReceipt>();

  function threadId(value: unknown): string {
    if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value))
      throw new MessagesError('invalid-request', 'Invalid thread reference');
    return value;
  }

  async function open(exec: Queryable, tenantId: string, id: string): Promise<Thread> {
    const thread = await loadThread(exec, tenantId, id);
    if (thread === null || thread.tenantId !== tenantId || thread.channel !== 'sms')
      throw new MessagesError('not-found', 'Thread unavailable in this staff scope');
    return thread;
  }

  async function view(exec: Queryable, thread: Thread): Promise<ThreadView> {
    const consent = await readConsent(exec, thread);
    const refused =
      thread.personRef === null
        ? { rows: [] }
        : await exec.query(
            `SELECT occurred_at, detail FROM audit_evidence.audit_event
              WHERE tenant_id = $1 AND stream = 'consent-event' AND action = 'send-refused'
                AND correlation_ref = $2
              ORDER BY occurred_at DESC, chain_seq DESC LIMIT 5`,
            [thread.tenantId, `consent:${thread.personRef}:sms:${thread.purpose}`],
          );
    return {
      threadId: thread.threadId,
      personRef: thread.personRef,
      purpose: thread.purpose,
      status: thread.status,
      consent: { state: consent?.currentState ?? 'none', timeZone: consent?.quietHoursTz ?? null },
      messages: thread.messages.map((message) => ({
        messageId: message.messageId,
        direction: message.direction,
        text: messageText(message.contentRef),
        occurredAt: message.occurredAt,
        deliveryState: message.deliveryState,
      })),
      refusals: refused.rows.map((row) => ({
        occurredAt: iso(row['occurred_at']),
        reason: String((row['detail'] as Record<string, unknown> | null)?.['reason'] ?? ''),
      })),
    };
  }

  /** Protected actions only. A denial is audited in its own transaction, then refused. */
  async function guarded<T>(
    { tenantId, actorRef }: MessagesCaller,
    operation: (exec: Queryable, tenantId: string, actorRef: string, at: string) => Promise<T>,
  ): Promise<T> {
    const at = deps.now();
    try {
      return await deps.transaction(tenantId, async (exec) => {
        const granted = await exec.query(
          `SELECT tenant_id, capability_id, scope, state, since_event_id, evidence_refs,
                  rollback_ref, synthetic
             FROM platform_core.capability_grant
            WHERE tenant_id = $1 AND scope_key = '(root)' AND capability_id = $2`,
          [tenantId, sendCapability],
        );
        const grants = granted.rows.map((row): CapabilityGrant => ({
          capabilityId: row['capability_id'] as CapabilityGrant['capabilityId'],
          tenantId: String(row['tenant_id']),
          scope: row['scope'] as CapabilityGrant['scope'],
          state: row['state'] as CapabilityGrant['state'],
          sinceEventId: row['since_event_id'] as string | null,
          evidenceRefs: row['evidence_refs'] as readonly string[],
          rollbackRef: String(row['rollback_ref']),
          synthetic: true,
        }));
        requireCapability(capabilityRegistryV1, grants, { tenantId, scope: {} }, sendCapability, {
          minimumState: 'scaffolded',
        });
        return operation(exec, tenantId, actorRef, at);
      });
    } catch (error) {
      if (error instanceof CapabilityDeniedError) {
        await deps.transaction(tenantId, (exec) =>
          deps.audit(
            exec,
            auditInputForAuthorityDecision(error.decision, {
              auditId: `deny-${randomUUID()}`,
              actorRef,
              occurredAt: at,
            }),
          ),
        );
        throw new MessagesError('refused', 'Capability denied');
      }
      throw error;
    }
  }

  return {
    async threads({ tenantId }) {
      return deps.transaction(tenantId, async (exec) => {
        const found = await exec.query(
          `SELECT thread_id, person_ref, purpose, status FROM comms.thread
            WHERE tenant_id = $1 AND channel = 'sms' ORDER BY thread_id`,
          [tenantId],
        );
        return found.rows.map((row) => ({
          threadId: String(row['thread_id']),
          personRef: row['person_ref'] === null ? null : String(row['person_ref']),
          purpose: String(row['purpose']) as Thread['purpose'],
          status: String(row['status']) as Thread['status'],
        }));
      });
    },

    async thread({ tenantId }, id) {
      threadId(id);
      return deps.transaction(tenantId, async (exec) => view(exec, await open(exec, tenantId, id)));
    },

    async send(caller, request) {
      threadId(request.threadId);
      if (
        typeof request.requestId !== 'string' ||
        !/^[a-z0-9-]{1,48}$/.test(request.requestId) ||
        !Object.hasOwn(messageTemplates, request.templateId)
      )
        throw new MessagesError('invalid-request', 'Invalid message');
      return guarded(caller, async (exec, tenantId, actorRef, at) => {
        const thread = await open(exec, tenantId, request.threadId);
        const personRef = thread.personRef;
        if (thread.status !== 'open' || personRef === null)
          throw new MessagesError('refused', 'Only an open thread with a matched patient can send');
        const messageId = `message-${createHash('sha256')
          .update(JSON.stringify([tenantId, thread.threadId, request.requestId]))
          .digest('hex')
          .slice(0, 24)}`;
        // A repeated request is the same message: never a second send.
        if (thread.messages.some((message) => message.messageId === messageId))
          return { outcome: 'sent', reason: null, thread: await view(exec, thread) };

        const queued = await readConsent(exec, thread);
        // Quiet hours are judged on the patient's own clock. A zone the clock reader does not
        // know reads as midnight, which refuses.
        const local = queued === null ? null : recipientClockReader(queued.quietHoursTz);
        const outcome = await sendAccountableMessage(
          {
            cpaas: deps.rail,
            appendConsentAudit: (input) =>
              deps.audit(exec, { ...input, auditId: `send-${randomUUID()}` }).then(() => undefined),
            // On the same READ COMMITTED transaction, so a withdrawal committed after the
            // first read is seen here.
            readConsentAtAttempt: () => readConsent(exec, thread),
            now: deps.now,
            appendTaskEventsOnce: async () => undefined,
          },
          {
            thread,
            consent: {
              tenantId,
              personRef,
              channel: 'sms',
              purpose: thread.purpose,
              state: queued,
              urgency: 'routine',
              asOf: at,
              ...(queued === null ? {} : { localHour: local?.(Date.parse(at)).hour ?? 0 }),
              actorRef,
              occurredAt: at,
            },
            actorRef,
            messageId,
            payloadRef: `${contentPrefix}${request.templateId}`,
            occurredAt: at,
          },
        );
        if (outcome.rail === null)
          return {
            outcome: 'refused',
            reason: outcome.consent.reason,
            thread: await view(exec, thread),
          };

        const rail = outcome.rail;
        const landed =
          (rail.status === 'accepted' || rail.status === 'deduplicated') &&
          rail.deliveryState !== 'failed';
        const vendorEventKey = `twilio-sim:${messageId}`;
        let next = await appendThreadMessage(exec, thread, {
          messageId,
          direction: 'outbound',
          contentRef: `${contentPrefix}${request.templateId}`,
          occurredAt: at,
          vendorEventKey,
          effectKey: rail.effectKey,
          deliveryState: landed ? rail.deliveryState : 'failed',
          holding: false,
        });
        if (landed) {
          for (const receipt of await deps.rail.drainReceipts())
            receipts.set(receipt.effectKey, receipt);
          const receipt = receipts.get(rail.effectKey);
          if (receipt !== undefined) {
            receipts.delete(rail.effectKey);
            next = await applyDeliveryReceipt(exec, next, {
              receiptId: `receipt-${createHash('sha256').update(receipt.receiptRef).digest('hex').slice(0, 24)}`,
              messageId,
              messageVendorEventKey: vendorEventKey,
              receiptEventKey: receipt.receiptRef,
              effectKey: rail.effectKey,
              outcome: 'delivered',
              observedAt: deps.now(),
            });
          }
        }
        return {
          outcome: landed ? 'sent' : 'failed',
          reason: landed ? null : rail.status,
          thread: await view(exec, next),
        };
      });
    },

    async consent(caller, request) {
      threadId(request.threadId);
      if (typeof request.granted !== 'boolean' || !patientTimeZones.includes(request.timeZone))
        throw new MessagesError('invalid-request', 'Invalid consent decision');
      return guarded(caller, async (exec, tenantId, actorRef, at) => {
        const thread = await open(exec, tenantId, request.threadId);
        if (thread.personRef === null)
          throw new MessagesError('refused', 'Consent needs a matched patient');
        const prior = await readConsent(exec, thread);
        const eventId = `consent-${randomUUID()}`;
        // The ledger orders by effective time. A second decision inside the same clock second
        // is placed one millisecond after the one it replaces, so the order stays the true one.
        const effectiveAt = new Date(
          Math.max(Date.parse(at), prior === null ? 0 : Date.parse(prior.effectiveAt) + 1),
        ).toISOString();
        // The consent module validates the event and derives its scope key and state.
        const { event } = appendConsentEvent([], {
          consentEventId: eventId,
          tenantId,
          personRef: thread.personRef,
          scope: { type: 'communication', channel: 'sms', purpose: thread.purpose },
          action: request.granted ? 'grant' : 'revoke',
          effectiveAt,
          source: 'staff_entry',
          evidenceRef: `synthetic-consent:${eventId}`,
          capturedBy: actorRef,
          jurisdiction: prior?.jurisdiction ?? 'virtual',
          policyVersion: 'consent-v1',
          quietHoursTz: request.timeZone,
          occurredAt: effectiveAt,
          synthetic: true,
        });
        await exec.query(
          `INSERT INTO consent.consent_event
             (tenant_id, consent_event_id, person_ref, scope_type, scope_key, channel, purpose,
              action, resulting_state, effective_at, source, evidence_ref, captured_by,
              jurisdiction, policy_version, quiet_hours_tz, occurred_at, synthetic)
           VALUES ($1,$2,$3,'communication',$4,'sms',$5,$6,$7,$8,'staff_entry',$9,$10,$11,$12,$13,$8,true)`,
          [
            tenantId,
            eventId,
            thread.personRef,
            event.scopeKey,
            thread.purpose,
            event.action,
            event.resultingState,
            effectiveAt,
            `synthetic-consent:${eventId}`,
            actorRef,
            event.jurisdiction,
            event.policyVersion,
            request.timeZone,
          ],
        );
        await exec.query(
          `INSERT INTO consent.consent_state
             (tenant_id, person_ref, scope_key, scope_type, channel, purpose, current_state,
              effective_at, expires_at, last_event_id, quiet_hours_tz, jurisdiction, synthetic)
           VALUES ($1,$2,$3,'communication','sms',$4,$5,$6,NULL,$7,$8,$9,true)
           ON CONFLICT (tenant_id, person_ref, scope_key) DO UPDATE
             SET current_state = EXCLUDED.current_state, effective_at = EXCLUDED.effective_at,
                 expires_at = NULL, last_event_id = EXCLUDED.last_event_id,
                 quiet_hours_tz = EXCLUDED.quiet_hours_tz, jurisdiction = EXCLUDED.jurisdiction`,
          [
            tenantId,
            thread.personRef,
            event.scopeKey,
            thread.purpose,
            event.resultingState,
            effectiveAt,
            eventId,
            request.timeZone,
            event.jurisdiction,
          ],
        );
        await deps.audit(exec, {
          auditId: eventId,
          tenantId,
          stream: 'consent-event',
          action: request.granted ? 'sms-consent-granted' : 'sms-consent-withdrawn',
          actorRef,
          occurredAt: at,
          correlationRef: eventId,
          synthetic: true,
        });
        return view(exec, thread);
      });
    },
  };
}

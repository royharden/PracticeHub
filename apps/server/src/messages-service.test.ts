import { describe, expect, it, vi } from 'vitest';

import type { AuditEmitInput } from '../../../modules/audit-evidence/src/audit.js';
import type { Queryable } from '../../../modules/events/src/store.js';
import type { AuthSession } from '../../../modules/identity/src/authn.js';
import { createMessagesHandler } from './messages-http.js';
import { createMessagesService, type MessagesDependencies } from './messages-service.js';

const tenant = 'northwind-synthetic';
const person = 'person-william-001';

/** Answers only the statements the send path issues, from the given consent states in order. */
function harness(at: string, consentStates: readonly string[], timeZone = 'UTC') {
  const audits: AuditEmitInput[] = [];
  const writes: string[] = [];
  let consentReads = 0;
  const exec: Queryable = {
    async query(text: string) {
      if (text.includes('platform_core.capability_grant'))
        return {
          rows: [
            {
              tenant_id: tenant,
              capability_id: 'consent.operational',
              scope: {},
              state: 'scaffolded',
              since_event_id: 'synthetic-cap-evt-0014',
              evidence_refs: ['synthetic-gate:wp-018-consent-scaffold'],
              rollback_ref: 'registry-event-replay',
              synthetic: true,
            },
          ],
        };
      if (text.includes('FROM comms.thread WHERE'))
        return {
          rows: [
            {
              tenant_id: tenant,
              thread_id: 'thread-william-001',
              person_ref: person,
              work_item_ref: 'workitem:thread-william-001',
              channel: 'sms',
              purpose: 'treatment',
              owner_ref: null,
              escalated: false,
              status: 'open',
              resolution_disposition: null,
              resolution_evidence_ref: null,
            },
          ],
        };
      if (text.includes('consent.consent_state')) {
        const state = consentStates[Math.min(consentReads, consentStates.length - 1)];
        consentReads += 1;
        return {
          rows: [
            {
              tenant_id: tenant,
              person_ref: person,
              scope_key: 'communication|channel=sms|purpose=treatment',
              purpose: 'treatment',
              current_state: state,
              effective_at: '2026-02-01T00:00:00Z',
              expires_at: null,
              last_event_id: 'nce-0001',
              quiet_hours_tz: timeZone,
              jurisdiction: 'NV',
            },
          ],
        };
      }
      if (/^\s*(INSERT|UPDATE)/.test(text)) writes.push(text);
      return { rows: [] };
    },
  };
  const sendMessage = vi.fn();
  const deps: MessagesDependencies = {
    transaction: (_tenantId, operation) => operation(exec),
    audit: async (_exec, input) => audits.push(input),
    rail: { sendMessage, drainReceipts: async () => [] },
    now: () => at,
  };
  const send = () =>
    createMessagesService(deps).send(
      { tenantId: tenant, actorRef: 'staff-synthetic' },
      { threadId: 'thread-william-001', requestId: 'request-1', templateId: 'please-call' },
    );
  return { send, sendMessage, audits, writes };
}

describe('messages door', () => {
  it('refuses a member connection with a 403 and one access audit row, before any thread read', async () => {
    const statements: string[] = [];
    const restricted = { current_role: 'practicehub_app', login_role: 'practicehub_app' };
    const client = {
      async query(text: string) {
        statements.push(text);
        // The tenant runner accepts only the restricted role with every privilege off.
        return text.includes('pg_catalog.pg_roles')
          ? {
              rows: [
                new Proxy(restricted, {
                  get: (row, key) =>
                    Reflect.get(row, key) ?? (key === 'row_security' ? 'on' : false),
                }),
              ],
            }
          : { rows: [] };
      },
      release() {},
    };
    const handle = createMessagesHandler({
      origin: 'http://127.0.0.1:20082',
      pool: { connect: async () => client },
      now: () => '2026-12-10T15:00:00Z',
    });
    const response = await handle(new Request('http://127.0.0.1:20082/api/messages/threads'), {
      role: 'member',
      session: { tenantId: tenant, personId: person } as AuthSession,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'role-refused' } });
    expect(
      statements.filter((sql) => /INSERT INTO audit_evidence\.audit_event/.test(sql)),
    ).toHaveLength(1);
    expect(statements.some((sql) => sql.includes('comms.thread'))).toBe(false);
  });
});

describe('messages send', () => {
  it('sends nothing when consent is withdrawn between queueing and sending', async () => {
    const run = harness('2026-12-05T15:00:00Z', ['opted_in', 'opted_out']);
    const result = await run.send();
    expect(result).toMatchObject({ outcome: 'refused', reason: 'opted-out' });
    expect(run.sendMessage).not.toHaveBeenCalled();
    expect(run.writes).toEqual([]);
    expect(run.audits.map((audit) => [audit.action, audit.detail?.['reason']])).toEqual([
      ['send-permitted', 'allowed'],
      ['send-refused', 'opted-out'],
    ]);
  });

  it('sends nothing during the patient’s quiet hours and audits the reason', async () => {
    // 05:00 UTC is 21:00 the previous evening in Los Angeles.
    const run = harness('2026-12-05T05:00:00Z', ['opted_in'], 'America/Los_Angeles');
    const result = await run.send();
    expect(result).toMatchObject({ outcome: 'refused', reason: 'quiet-hours-deferred' });
    expect(run.sendMessage).not.toHaveBeenCalled();
    expect(run.writes).toEqual([]);
    expect(run.audits.map((audit) => audit.action)).toEqual(['send-refused']);
  });
});

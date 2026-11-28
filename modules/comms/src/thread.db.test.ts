import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { appendEvents, holdingReplyEvents } from '@practicehub/events';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { applyDeliveryReceipt } from './thread-store.js';
import { openThread, recordMessage } from './thread.js';
import {
  appendHoldingTaskEventsOnce,
  openAccountableThread,
  resolveAccountableThread,
  takeAccountableThread,
} from './workitem-consumer.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const tenant = 'northwind-synthetic';
const run = randomUUID();
const key = (label: string): string => `${label}-${run}`;
const disposable = process.env['PRACTICEHUB_COMMS_V1_DISPOSABLE_RUN'];
const isolatedPort = process.env['PRACTICEHUB_COMMS_V1_DISPOSABLE_PORT'];
const isolated = disposable !== undefined || isolatedPort !== undefined;
if (
  isolated &&
  (!disposable ||
    !/^[a-f0-9]{32}$/.test(disposable) ||
    !isolatedPort ||
    process.env['PRACTICEHUB_DB_HOST'] !== undefined ||
    process.env['PRACTICEHUB_DB_PORT'] !== undefined)
)
  throw new Error('Dedicated v1 run and port required, without prepared endpoint inputs');
const host = isolated ? '127.0.0.1' : process.env['PRACTICEHUB_DB_HOST'];
const port = Number(isolated ? isolatedPort : process.env['PRACTICEHUB_DB_PORT']);
if (
  !host ||
  !['127.0.0.1', '::1'].includes(host) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
)
  throw new Error('Explicit v1 loopback endpoint required');
const database = isolated ? `ph_comms_v1_${disposable}` : 'practicehub';
const owner = new Client({
  host,
  port,
  database,
  user: 'practicehub',
  password: 'practicehub_synthetic_local',
});
const app = new Client({
  host,
  port,
  database,
  user: 'practicehub_app',
  password: 'practicehub_app_synthetic_local',
});
const app2 = new Client({
  host,
  port,
  database,
  user: 'practicehub_app',
  password: 'practicehub_app_synthetic_local',
});
const provisioning = [
  'infra/postgres/init/001-bootstrap.sql',
  'modules/platform-core/migrations/0001-tenancy.sql',
  'modules/events/migrations/0010-events.sql',
  'modules/events/migrations/0012-workitems.sql',
  'modules/comms/migrations/0018-thread.sql',
  'infra/postgres/init/002-seed.sql',
  'infra/postgres/seed/003-tenancy-seed.sql',
  'infra/postgres/seed/014-workitems-seed.sql',
];

beforeAll(async () => {
  await owner.connect();
  if (isolated) {
    const custody = await owner.query(
      `SELECT current_database() = $1 AND shobj_description(oid, 'pg_database') = $2
       AND to_regnamespace('comms') IS NULL AS owned FROM pg_database WHERE datname = current_database()`,
      [database, `practicehub:wp044:v1:disposable:${disposable}`],
    );
    if (custody.rows[0]?.owned !== true) throw new Error('Disposable v1 custody mismatch');
    for (const path of provisioning) await owner.query(readFileSync(`${repoRoot}/${path}`, 'utf8'));
  }
  const ready = await owner.query(
    `SELECT to_regclass('comms.thread') IS NOT NULL AND EXISTS
     (SELECT 1 FROM events.sla_policy WHERE tenant_id=$1 AND policy_id='sla-concierge' AND version=1) AS ready`,
    [tenant],
  );
  if (ready.rows[0]?.ready !== true) throw new Error('Prepared v1 schema or SLA seed missing');
  await app.connect();
  await app2.connect();
});

afterAll(async () => {
  try {
    await releaseAndClean('close');
  } finally {
    await owner.end();
  }
});

let committed: { thread: string; work: string; fence?: string } | undefined;

async function commitFixture(thread: string, work: string, fence?: string): Promise<void> {
  if (committed) throw new Error('Previous committed fixture still needs cleanup');
  await app.query('COMMIT');
  committed = { thread, work, ...(fence === undefined ? {} : { fence }) };
}

// A rejected ROLLBACK does not establish that the session released its locks.
async function releaseAndClean(action: 'rollback' | 'close'): Promise<void> {
  const errors: unknown[] = [];
  const releases = await Promise.allSettled(
    [app, app2].map(async (client) => {
      if (action === 'rollback') {
        try {
          await client.query('ROLLBACK');
          return;
        } catch (error) {
          errors.push(error);
        }
      }
      await client.end();
    }),
  );
  for (const release of releases) {
    if (release.status === 'rejected') errors.push(release.reason);
  }
  if (releases.some((release) => release.status === 'rejected')) {
    throw new AggregateError(
      errors,
      'Application session closure unconfirmed; owner cleanup deferred',
    );
  }

  try {
    await cleanCommittedFixture();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length)
    throw new AggregateError(errors, 'Failed to release clients or clean v1 fixtures');
}

afterEach(() => releaseAndClean('rollback'));

async function cleanCommittedFixture(): Promise<void> {
  if (!committed) return;
  const { thread, work, fence } = committed;
  await owner.query('BEGIN');
  try {
    if (fence)
      await owner.query(
        'DELETE FROM comms.holding_task_effect WHERE tenant_id=$1 AND work_item_ref=$2 AND idempotency_key=$3',
        [tenant, work, fence],
      );
    await owner.query(
      'DELETE FROM comms.thread WHERE tenant_id=$1 AND thread_id=$2 AND work_item_ref=$3',
      [tenant, thread, work],
    );
    await owner.query('DELETE FROM events.sla_timer WHERE tenant_id=$1 AND work_item_id=$2', [
      tenant,
      work,
    ]);
    await owner.query('DELETE FROM events.work_item_event WHERE tenant_id=$1 AND work_item_id=$2', [
      tenant,
      work,
    ]);
    await owner.query('DELETE FROM events.work_item WHERE tenant_id=$1 AND work_item_id=$2', [
      tenant,
      work,
    ]);
    await owner.query('COMMIT');
    committed = undefined;
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
}

async function begin(): Promise<void> {
  await app.query('BEGIN');
  await app.query(`SET LOCAL practicehub.tenant_id = 'northwind-synthetic'`);
}

async function beginOn(client: Client): Promise<void> {
  await client.query('BEGIN');
  await client.query(`SET LOCAL practicehub.tenant_id = 'northwind-synthetic'`);
}

describe('Thread database concurrency and idempotency', () => {
  it('locks live message state so a stale receipt cannot regress delivered', async () => {
    await begin();
    try {
      await app.query(
        `INSERT INTO comms.thread
        (tenant_id,thread_id,person_ref,work_item_ref,channel,purpose,owner_ref,escalated,status,synthetic)
        VALUES ($1,$2,'person-1',$3,'sms','treatment','guide-1',false,'open',true)`,
        [tenant, key('db-thread-receipt'), key('work-db-receipt')],
      );
      await app.query(
        `INSERT INTO comms.thread_message
        (tenant_id,thread_id,message_id,direction,content_ref,vendor_event_key,effect_key,delivery_state,holding,occurred_at,synthetic)
        VALUES ($1,$2,$3,'outbound','content:1',$4,$5,'unknown',false,'2026-09-12T14:00:00Z',true)`,
        [
          tenant,
          key('db-thread-receipt'),
          key('db-message-receipt'),
          key('vendor-db-1'),
          key('effect-db-1'),
        ],
      );
      const stale = recordMessage(
        openThread({
          tenantId: 'northwind-synthetic',
          threadId: key('db-thread-receipt'),
          personRef: 'person-1',
          workItemId: key('work-db-receipt'),
          channel: 'sms',
          purpose: 'treatment',
          ownerRef: 'guide-1',
        }),
        {
          messageId: key('db-message-receipt'),
          direction: 'outbound',
          contentRef: 'content:1',
          occurredAt: '2026-09-12T14:00:00Z',
          vendorEventKey: key('vendor-db-1'),
          effectKey: key('effect-db-1'),
          holding: false,
        },
      );
      await applyDeliveryReceipt(app, stale, {
        receiptId: key('db-receipt-accepted'),
        messageId: key('db-message-receipt'),
        messageVendorEventKey: key('vendor-db-1'),
        receiptEventKey: key('receipt-event-db-accepted'),
        effectKey: key('effect-db-1'),
        outcome: 'accepted',
        observedAt: '2026-09-12T14:01:00Z',
      });
      await applyDeliveryReceipt(app, stale, {
        receiptId: key('db-receipt-delivered'),
        messageId: key('db-message-receipt'),
        messageVendorEventKey: key('vendor-db-1'),
        receiptEventKey: key('receipt-event-db-delivered'),
        effectKey: key('effect-db-1'),
        outcome: 'delivered',
        observedAt: '2026-09-12T14:01:30Z',
      });
      await applyDeliveryReceipt(app, stale, {
        receiptId: key('db-receipt-accepted'),
        messageId: key('db-message-receipt'),
        messageVendorEventKey: key('vendor-db-1'),
        receiptEventKey: key('receipt-event-db-accepted'),
        effectKey: key('effect-db-1'),
        outcome: 'accepted',
        observedAt: '2026-09-12T14:01:00.000Z',
      });
      await expect(
        applyDeliveryReceipt(app, stale, {
          receiptId: key('db-receipt-late'),
          messageId: key('db-message-receipt'),
          messageVendorEventKey: key('vendor-db-1'),
          receiptEventKey: key('receipt-event-db-late'),
          effectKey: key('effect-db-1'),
          outcome: 'accepted',
          observedAt: '2026-09-12T14:02:00Z',
        }),
      ).rejects.toThrow('regress a terminal');
      const receiptCount = await app.query(
        `SELECT count(*)::int AS count FROM comms.delivery_receipt
          WHERE tenant_id=$1 AND message_id=$2`,
        [tenant, key('db-message-receipt')],
      );
      expect(receiptCount.rows[0]?.['count']).toBe(2);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('persists a same-transaction holding fence and refuses changed replay intent', async () => {
    await begin();
    try {
      const opened = await openAccountableThread(app, {
        tenantId: 'northwind-synthetic',
        threadId: key('db-thread-holding'),
        personRef: 'person-1',
        workItemId: key('db-work-holding'),
        ownerRef: 'guide-1',
        poolId: null,
        serviceTier: 'concierge',
        slaPolicyId: 'sla-concierge',
        policyVersion: 1,
        openedAt: '2026-09-12T14:00:00Z',
        firstResponseDueAt: '2026-09-12T15:00:00Z',
        actorRef: 'router-1',
      });
      const awaitingReply = await appendEvents(
        app,
        'northwind-synthetic',
        opened.workItem.workItemId,
        [
          {
            workItemId: opened.workItem.workItemId,
            eventSeq: opened.workItem.lastEventSeq + 1,
            eventType: 'inbound_received',
            occurredAt: '2026-09-12T14:04:00Z',
          },
          {
            workItemId: opened.workItem.workItemId,
            eventSeq: opened.workItem.lastEventSeq + 2,
            eventType: 'timer_started',
            occurredAt: '2026-09-12T14:04:00Z',
            timerType: 'next_response',
            dueAt: '2026-09-12T15:04:00Z',
          },
        ],
      );
      const events = holdingReplyEvents({
        workItemId: opened.workItem.workItemId,
        baseSeq: awaitingReply.lastEventSeq,
        occurredAt: '2026-09-12T14:05:00Z',
        actorRef: 'guide-1',
        resolutionDueAt: '2026-09-12T18:00:00Z',
      });
      const input = {
        tenantId: 'northwind-synthetic',
        idempotencyKey: key('holding-db-1'),
        events,
        createdAt: '2026-09-12T14:05:00Z',
      };
      await expect(appendHoldingTaskEventsOnce(app, input)).resolves.toBe('appended');
      await expect(appendHoldingTaskEventsOnce(app, input)).resolves.toBe('duplicate');
      const changed = holdingReplyEvents({
        workItemId: opened.workItem.workItemId,
        baseSeq: awaitingReply.lastEventSeq,
        occurredAt: '2026-09-12T14:05:00Z',
        actorRef: 'guide-1',
        resolutionDueAt: '2026-09-12T20:00:00Z',
      });
      await expect(appendHoldingTaskEventsOnce(app, { ...input, events: changed })).rejects.toThrow(
        'changed intent',
      );
      const rows = await app.query(
        `SELECT count(*)::int AS count FROM comms.holding_task_effect WHERE tenant_id=$1 AND idempotency_key=$2`,
        [tenant, key('holding-db-1')],
      );
      expect(rows.rows[0]?.['count']).toBe(1);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('serializes two claimers and resolves Thread plus WorkItem together', async () => {
    await begin();
    const opened = await openAccountableThread(app, {
      tenantId: 'northwind-synthetic',
      threadId: key('db-thread-race'),
      personRef: 'person-1',
      workItemId: key('db-work-race'),
      ownerRef: null,
      poolId: 'guide-pool',
      serviceTier: 'concierge',
      slaPolicyId: 'sla-concierge',
      policyVersion: 1,
      openedAt: '2026-09-12T14:00:00Z',
      firstResponseDueAt: '2026-09-12T15:00:00Z',
      actorRef: 'router-1',
    });
    await commitFixture(opened.thread.threadId, opened.workItem.workItemId);

    const context = { transcriptRef: key('transcript:db-thread-race'), timerState: [] };
    await beginOn(app);
    const first = await takeAccountableThread(app, {
      thread: opened.thread,
      toOwnerRef: 'guide-1',
      actorRef: 'guide-1',
      occurredAt: '2026-09-12T14:01:00Z',
      contextPackage: context,
    });
    await beginOn(app2);
    const second = takeAccountableThread(app2, {
      thread: opened.thread,
      toOwnerRef: 'guide-2',
      actorRef: 'guide-2',
      occurredAt: '2026-09-12T14:01:00Z',
      contextPackage: context,
    });
    const beforeCommit = await Promise.race([
      second.then(
        () => 'resolved',
        () => 'rejected',
      ),
      new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 100)),
    ]);
    expect(beforeCommit).toBe('blocked');
    await app.query('COMMIT');
    await expect(second).rejects.toThrow('non-escalated thread is not claimable');
    await app2.query('ROLLBACK');
    expect(first.ownerRef).toBe('guide-1');

    await beginOn(app);
    await resolveAccountableThread(app, {
      thread: { ...opened.thread, ownerRef: 'guide-1' },
      actorRef: 'guide-1',
      occurredAt: '2026-09-12T16:00:00Z',
      disposition: 'answered',
      evidenceRef: key('audit:db-race'),
    });
    await app.query('COMMIT');
    const state = await owner.query(
      `SELECT t.status AS thread_status, w.status AS work_status
      FROM comms.thread t JOIN events.work_item w
        ON w.tenant_id=t.tenant_id AND w.work_item_id=t.work_item_ref
      WHERE t.tenant_id=$1 AND t.thread_id=$2`,
      [tenant, key('db-thread-race')],
    );
    expect(state.rows[0]).toMatchObject({ thread_status: 'resolved', work_status: 'resolved' });
  });

  it('survives a committed boundary with one immutable holding intent', async () => {
    await begin();
    const opened = await openAccountableThread(app, {
      tenantId: 'northwind-synthetic',
      threadId: key('db-thread-restart'),
      personRef: 'person-1',
      workItemId: key('db-work-restart'),
      ownerRef: 'guide-1',
      poolId: null,
      serviceTier: 'concierge',
      slaPolicyId: 'sla-concierge',
      policyVersion: 1,
      openedAt: '2026-09-12T14:00:00Z',
      firstResponseDueAt: '2026-09-12T15:00:00Z',
      actorRef: 'router-1',
    });
    const awaitingReply = await appendEvents(
      app,
      'northwind-synthetic',
      opened.workItem.workItemId,
      [
        {
          workItemId: opened.workItem.workItemId,
          eventSeq: opened.workItem.lastEventSeq + 1,
          eventType: 'inbound_received',
          occurredAt: '2026-09-12T14:04:00Z',
        },
        {
          workItemId: opened.workItem.workItemId,
          eventSeq: opened.workItem.lastEventSeq + 2,
          eventType: 'timer_started',
          occurredAt: '2026-09-12T14:04:00Z',
          timerType: 'next_response',
          dueAt: '2026-09-12T15:04:00Z',
        },
      ],
    );
    const events = holdingReplyEvents({
      workItemId: opened.workItem.workItemId,
      baseSeq: awaitingReply.lastEventSeq,
      occurredAt: '2026-09-12T14:05:00Z',
      actorRef: 'guide-1',
      resolutionDueAt: '2026-09-12T18:00:00Z',
    });
    const input = {
      tenantId: 'northwind-synthetic',
      idempotencyKey: key('holding-db-restart'),
      events,
      createdAt: '2026-09-12T14:05:00Z',
    };
    await appendHoldingTaskEventsOnce(app, input);
    await commitFixture(opened.thread.threadId, opened.workItem.workItemId, input.idempotencyKey);

    const restarted = new Client({
      host,
      port,
      database,
      user: 'practicehub_app',
      password: 'practicehub_app_synthetic_local',
    });
    await restarted.connect();
    try {
      await beginOn(restarted);
      await expect(appendHoldingTaskEventsOnce(restarted, input)).resolves.toBe('duplicate');
      const changed = holdingReplyEvents({
        workItemId: opened.workItem.workItemId,
        baseSeq: awaitingReply.lastEventSeq,
        occurredAt: '2026-09-12T14:05:00Z',
        actorRef: 'guide-1',
        resolutionDueAt: '2026-09-12T20:00:00Z',
      });
      await expect(
        appendHoldingTaskEventsOnce(restarted, { ...input, events: changed }),
      ).rejects.toThrow('changed intent');
      const persisted = await restarted.query(
        `SELECT
      (SELECT count(*)::int FROM comms.holding_task_effect WHERE tenant_id=$1 AND idempotency_key=$2) AS fence_count,
      (SELECT count(*)::int FROM events.work_item_event
        WHERE tenant_id=$1 AND work_item_id=$3
          AND (event_type IN ('holding_reply','timer_paused')
            OR (event_type='timer_started' AND timer_type='resolution'))) AS event_count,
      (SELECT count(*)::int FROM events.sla_timer
        WHERE tenant_id=$1 AND work_item_id=$3 AND timer_type='resolution'
          AND due_at='2026-09-12T18:00:00Z') AS timer_count`,
        [tenant, key('holding-db-restart'), key('db-work-restart')],
      );
      expect(persisted.rows[0]).toMatchObject({ fence_count: 1, event_count: 3, timer_count: 1 });
    } finally {
      try {
        await restarted.query('ROLLBACK');
      } finally {
        await restarted.end();
      }
    }
  });

  it('reassigns an owned escalated Thread with context and one owner', async () => {
    await begin();
    const opened = await openAccountableThread(app, {
      tenantId: 'northwind-synthetic',
      threadId: key('db-thread-escalated'),
      personRef: 'person-1',
      workItemId: key('db-work-escalated'),
      ownerRef: 'guide-1',
      poolId: null,
      serviceTier: 'concierge',
      slaPolicyId: 'sla-concierge',
      policyVersion: 1,
      openedAt: '2026-09-12T14:00:00Z',
      firstResponseDueAt: '2026-09-12T15:00:00Z',
      actorRef: 'router-1',
    });
    await appendEvents(app, 'northwind-synthetic', opened.workItem.workItemId, [
      {
        workItemId: opened.workItem.workItemId,
        eventSeq: opened.workItem.lastEventSeq + 1,
        eventType: 'escalated',
        occurredAt: '2026-09-12T15:00:00Z',
        escalationStep: 1,
        escalationAction: 'notify_supervisor',
        escalationTarget: 'supervisor-1',
      },
    ]);
    await app.query(
      `UPDATE comms.thread SET escalated=true
      WHERE tenant_id=$1 AND thread_id=$2`,
      [tenant, key('db-thread-escalated')],
    );
    const reassigned = await takeAccountableThread(app, {
      thread: { ...opened.thread, escalated: true },
      toOwnerRef: 'guide-2',
      actorRef: 'supervisor-1',
      occurredAt: '2026-09-12T15:01:00Z',
      contextPackage: { transcriptRef: key('transcript:db-thread-escalated'), timerState: [] },
    });
    await commitFixture(opened.thread.threadId, opened.workItem.workItemId);
    const projection = await owner.query(
      `SELECT t.owner_ref AS thread_owner, w.owner_ref AS work_owner,
      w.watchers FROM comms.thread t JOIN events.work_item w
        ON w.tenant_id=t.tenant_id AND w.work_item_id=t.work_item_ref
      WHERE t.tenant_id=$1 AND t.thread_id=$2`,
      [tenant, key('db-thread-escalated')],
    );
    expect(projection.rows[0]).toMatchObject({ thread_owner: 'guide-2', work_owner: 'guide-2' });
    expect(projection.rows[0]?.['watchers']).toContain('guide-1');
    expect(reassigned.ownerRef).toBe('guide-2');
  });

  it('rolls back upstream resolution when the Thread projection update fails', async () => {
    await begin();
    const opened = await openAccountableThread(app, {
      tenantId: 'northwind-synthetic',
      threadId: key('db-thread-rollback'),
      personRef: 'person-1',
      workItemId: key('db-work-rollback'),
      ownerRef: 'guide-1',
      poolId: null,
      serviceTier: 'concierge',
      slaPolicyId: 'sla-concierge',
      policyVersion: 1,
      openedAt: '2026-09-12T14:00:00Z',
      firstResponseDueAt: '2026-09-12T15:00:00Z',
      actorRef: 'router-1',
    });
    await commitFixture(opened.thread.threadId, opened.workItem.workItemId);

    await beginOn(app);
    await expect(
      resolveAccountableThread(app, {
        thread: { ...opened.thread, threadId: key('db-thread-missing') },
        actorRef: 'guide-1',
        occurredAt: '2026-09-12T16:00:00Z',
        disposition: 'answered',
        evidenceRef: 'audit:rollback',
      }),
    ).rejects.toThrow('roll back the WorkItem resolution');
    await app.query('ROLLBACK');
    const state = await owner.query(
      `SELECT status FROM events.work_item WHERE tenant_id=$1 AND work_item_id=$2`,
      [tenant, key('db-work-rollback')],
    );
    expect(state.rows[0]?.['status']).toBe('open');
  });
});

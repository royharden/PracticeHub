import type { Queryable } from '@practicehub/events';
import { describe, expect, it, vi } from 'vitest';

import { PracticeHubIntakeReadStore } from './intake-read-store.js';
import { IntakeError } from './intake-types.js';

const tenant = 'northwind-synthetic';
const intake = 'intake-synthetic-001';
const instant = '2026-09-12T10:00:00Z';

function submission(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: tenant,
    intake_ref: intake,
    prospect_ref: 'prospect-synthetic-001',
    governed_person_ref: null,
    definition_id: 'prospective-intake',
    definition_version: '2026-09-12',
    status: 'submitted',
    work_item_ref: 'wi-intake-001',
    response_due_at: new Date('2026-09-12T14:00:00Z'),
    submitted_at: new Date(instant),
    last_event_id: 'consent-001',
    synthetic: true,
    ...overrides,
  };
}

function consent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: tenant,
    intake_ref: intake,
    event_id: 'consent-001',
    prospect_ref: 'prospect-synthetic-001',
    event_type: 'collection-consent-granted',
    purpose: 'quiz-collection',
    quiz_version: '2026-09-12',
    notice_version: 'privacy-v1',
    embedding_origin: 'https://intake.synthetic.test',
    evidence_ref: 'evidence:consent-001',
    evidence_hash: 'a'.repeat(64),
    governed_person_ref: null,
    source_event_id: null,
    occurred_at: new Date(instant),
    synthetic: true,
    ...overrides,
  };
}

function recording(rows: Array<Record<string, unknown>>) {
  const query = vi.fn<Queryable['query']>().mockResolvedValue({ rows, rowCount: rows.length });
  return { query, store: new PracticeHubIntakeReadStore({ query }, tenant) };
}

describe('WP042 native persisted intake reads (recording transport, not a database)', () => {
  it('maps actual persisted submission columns without inventing unpersisted IntakeRecord fields', async () => {
    const { query, store } = recording([submission()]);
    await expect(store.loadSubmission(intake)).resolves.toEqual({
      tenantId: tenant,
      intakeRef: intake,
      prospectRef: 'prospect-synthetic-001',
      governedPersonRef: null,
      definitionId: 'prospective-intake',
      definitionVersion: '2026-09-12',
      status: 'submitted',
      workItemRef: 'wi-intake-001',
      responseDueAt: '2026-09-12T14:00:00Z',
      submittedAt: instant,
      lastEventId: 'consent-001',
      synthetic: true,
    });
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        'FROM portal_intake.intake_submission WHERE tenant_id=$1 AND intake_ref=$2',
      ),
      [tenant, intake],
    );
    expect(query.mock.calls[0]?.[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE|SET|BEGIN|COMMIT)\b/);
  });

  it('preserves abandoned null receipts, actual person link and stored synthetic marker', async () => {
    const { store } = recording([
      submission({
        status: 'abandoned',
        work_item_ref: null,
        response_due_at: null,
        governed_person_ref: 'person:synthetic-001',
        synthetic: false,
        submitted_at: instant,
      }),
    ]);
    await expect(store.loadSubmission(intake)).resolves.toMatchObject({
      status: 'abandoned',
      workItemRef: null,
      responseDueAt: null,
      governedPersonRef: 'person:synthetic-001',
      synthetic: false,
      submittedAt: instant,
    });
  });

  it('returns missing state explicitly, with no memory fallback', async () => {
    const { store } = recording([]);
    await expect(store.loadSubmission(intake)).resolves.toBeNull();
    await expect(store.loadCollectionConsentLog(intake)).resolves.toEqual([]);
  });

  it('loads granted/declined evidence and linked person without changing evidence or source identity', async () => {
    const rows = [
      consent(),
      consent({ event_id: 'consent-002', event_type: 'collection-consent-declined' }),
      consent({
        event_id: 'link-001',
        event_type: 'subject-linked',
        source_event_id: 'consent-001',
        governed_person_ref: 'person:synthetic-001',
        occurred_at: '2026-09-12T10:05:00Z',
      }),
    ];
    const before = JSON.stringify(rows);
    const { store, query } = recording(rows);
    const log = await store.loadCollectionConsentLog(intake);
    expect(log).toEqual([
      {
        eventId: 'consent-001',
        tenantId: tenant,
        intakeRef: intake,
        prospectRef: 'prospect-synthetic-001',
        decision: 'granted',
        purpose: 'quiz-collection',
        quizVersion: '2026-09-12',
        noticeVersion: 'privacy-v1',
        embeddingOrigin: 'https://intake.synthetic.test',
        evidenceRef: 'evidence:consent-001',
        evidenceHash: 'a'.repeat(64),
        occurredAt: instant,
        synthetic: true,
      },
      {
        eventId: 'consent-002',
        tenantId: tenant,
        intakeRef: intake,
        prospectRef: 'prospect-synthetic-001',
        decision: 'declined',
        purpose: 'quiz-collection',
        quizVersion: '2026-09-12',
        noticeVersion: 'privacy-v1',
        embeddingOrigin: 'https://intake.synthetic.test',
        evidenceRef: 'evidence:consent-001',
        evidenceHash: 'a'.repeat(64),
        occurredAt: instant,
        synthetic: true,
      },
      {
        eventId: 'link-001',
        tenantId: tenant,
        intakeRef: intake,
        prospectRef: 'prospect-synthetic-001',
        decision: 'granted',
        purpose: 'quiz-collection',
        quizVersion: '2026-09-12',
        noticeVersion: 'privacy-v1',
        embeddingOrigin: 'https://intake.synthetic.test',
        evidenceRef: 'evidence:consent-001',
        evidenceHash: 'a'.repeat(64),
        occurredAt: '2026-09-12T10:05:00Z',
        governedPersonRef: 'person:synthetic-001',
        sourceEventId: 'consent-001',
        synthetic: true,
      },
    ]);
    expect(JSON.stringify(rows)).toBe(before);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('WHERE tenant_id=$1 AND intake_ref=$2'),
      [tenant, intake],
    );
    expect(query.mock.calls[0]?.[0]).toContain(
      "event_type IN ('collection-consent-granted','collection-consent-declined','subject-linked')",
    );
    expect(query.mock.calls[0]?.[0]).toContain('ORDER BY occurred_at,event_id');
  });

  it.each(['loadSubmission', 'loadCollectionConsentLog'] as const)(
    'rejects a foreign row returned by %s',
    async (method) => {
      const row = method === 'loadSubmission' ? submission : consent;
      const { store } = recording([row({ tenant_id: 'riverbend-synthetic' })]);
      await expect(store[method](intake)).rejects.toThrow(/scope does not match/);
    },
  );

  it.each(['loadSubmission', 'loadCollectionConsentLog'] as const)(
    'rejects another intake returned by %s',
    async (method) => {
      const row = method === 'loadSubmission' ? submission : consent;
      const { store } = recording([row({ intake_ref: 'other-intake' })]);
      await expect(store[method](intake)).rejects.toThrow(/scope does not match/);
    },
  );

  it.each(['loadSubmission', 'loadCollectionConsentLog'] as const)(
    'keeps tenant and request values out of SQL text in %s',
    async (method) => {
      const otherTenant = "tenant' OR true--";
      const otherIntake = "intake' OR true--";
      const query = vi.fn<Queryable['query']>().mockResolvedValue({ rows: [] });
      await new PracticeHubIntakeReadStore({ query }, otherTenant)[method](otherIntake);
      expect(query.mock.calls[0]?.[1]).toEqual([otherTenant, otherIntake]);
      expect(query.mock.calls[0]?.[0]).not.toContain(otherTenant);
      expect(query.mock.calls[0]?.[0]).not.toContain(otherIntake);
    },
  );

  it.each([
    { event_type: 'submitted' },
    { purpose: 'marketing' },
    { synthetic: false },
    { evidence_hash: 'bad-hash' },
    { source_event_id: 'unexpected-link' },
    {
      event_type: 'subject-linked',
      source_event_id: null,
      governed_person_ref: 'person:synthetic-001',
    },
    { occurred_at: 'not-a-time' },
    { notice_version: null },
  ])('refuses invalid consent evidence %j', async (overrides) => {
    const { store } = recording([consent(overrides)]);
    await expect(store.loadCollectionConsentLog(intake)).rejects.toThrow(IntakeError);
  });

  it.each([
    { status: 'unknown' },
    { work_item_ref: null },
    { response_due_at: null },
    { synthetic: undefined },
  ])('refuses invalid submission %j', async (overrides) => {
    const { store } = recording([submission(overrides)]);
    await expect(store.loadSubmission(intake)).rejects.toThrow(IntakeError);
  });

  it('refuses duplicate submission rows', async () => {
    const { store } = recording([submission(), submission()]);
    await expect(store.loadSubmission(intake)).rejects.toThrow(/not unique/);
  });

  it('rejects blank scope without consulting transport', async () => {
    const { query, store } = recording([]);
    expect(() => new PracticeHubIntakeReadStore({ query }, ' ')).toThrow(IntakeError);
    await expect(store.loadSubmission('')).rejects.toThrow(IntakeError);
    await expect(store.loadCollectionConsentLog('')).rejects.toThrow(IntakeError);
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['loadSubmission', 'loadCollectionConsentLog'] as const)(
    'propagates actual transport errors from %s',
    async (method) => {
      const failure = new Error('synthetic unavailable DB');
      const query = vi.fn<Queryable['query']>().mockRejectedValue(failure);
      await expect(new PracticeHubIntakeReadStore({ query }, tenant)[method](intake)).rejects.toBe(
        failure,
      );
      expect(query).toHaveBeenCalledTimes(1);
    },
  );
});

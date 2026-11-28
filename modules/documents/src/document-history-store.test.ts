/** Recording-transport unit evidence only: no PostgreSQL, RLS or durability proof. */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  appendDocumentEvent,
  documentFiledAuditInput,
  type DocumentEventInput,
} from './document.js';
import {
  appendDocumentHistory,
  loadDocumentHistory,
  type AppendDocumentHistory,
  type DocumentHistorySql,
} from './document-history-store.js';
import type { DocumentVersionInput } from './records.js';
import type { SignatureEvidence } from './esign-port.js';

const tenantId = 'northwind-synthetic';
const documentId = 'document-1';
const hash = 'a'.repeat(64);
const receipt: DocumentEventInput = {
  tenantId,
  documentId,
  documentEventId: 'event-1',
  eventType: 'received',
  actorRef: 'synthetic-staff:one',
  occurredAt: '2026-10-31T00:00:00Z',
  source: 'portal_upload',
  blobRef: `blob://documents/${hash}`,
  contentHash: hash,
  contentBytes: 12,
  mediaType: 'application/pdf',
  pageCount: 1,
  synthetic: true,
};
const original: DocumentVersionInput = {
  tenantId,
  documentId,
  versionEventId: 'version-1',
  versionNo: 1,
  kind: 'original',
  blobRef: `blob://documents/${hash}`,
  contentHash: hash,
  contentBytes: 12,
  mediaType: 'application/pdf',
  actorRef: 'synthetic-staff:one',
  occurredAt: receipt.occurredAt,
  synthetic: true,
};
const signature: SignatureEvidence = {
  requestId: 'opaque Request ID / preserved verbatim',
  tenantId,
  documentId,
  versionNo: 2,
  status: 'signed',
  signerRefs: ['synthetic-person:one'],
  method: 'click-to-sign',
  certificateHash: 'b'.repeat(64),
  signedAt: '2026-10-31T00:01:00Z',
  synthetic: true,
};
const signed: DocumentVersionInput = {
  ...original,
  versionEventId: 'version-2',
  versionNo: 2,
  kind: 'esign-execution',
  supersedesVersionNo: 1,
  signature,
};
const batch = (overrides: Partial<AppendDocumentHistory> = {}): AppendDocumentHistory => ({
  tenantId,
  documentId,
  expected: { eventIds: [], versionEventIds: [] },
  events: [receipt],
  versions: [original],
  ...overrides,
});
const unmatchedEvent: DocumentEventInput = {
  tenantId,
  documentId,
  documentEventId: 'event-2',
  eventType: 'auto_match_failed',
  actorRef: receipt.actorRef,
  occurredAt: receipt.occurredAt,
  holdUntil: '2026-11-30T00:00:00Z',
  synthetic: true,
};
const quarantinedEvent: DocumentEventInput = {
  tenantId,
  documentId,
  documentEventId: 'event-2',
  eventType: 'quarantined',
  actorRef: receipt.actorRef,
  occurredAt: receipt.occurredAt,
  synthetic: true,
  quarantineReason: 'suspected-misdirection',
  observedAttributeNames: ['sender-fax', 'mrn'],
};
const filedEvent: DocumentEventInput = {
  tenantId,
  documentId,
  documentEventId: 'event-3',
  eventType: 'filed',
  actorRef: receipt.actorRef,
  occurredAt: receipt.occurredAt,
  synthetic: true,
  matchedPersonRef: 'synthetic-person:one',
  evidenceRef: 'synthetic-evidence:one',
};
type Row = Record<string, unknown>;
const timestampColumns = ['occurred_at', 'hold_until', 'esign_signed_at'];
/** node-pg returns timestamptz columns as Date objects, so reads must accept that shape. */
const driverRow = (row: Row): Row =>
  Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      timestampColumns.includes(column) && typeof value === 'string' ? new Date(value) : value,
    ]),
  );

class RecordingSql implements DocumentHistorySql {
  public readonly calls: { text: string; params: readonly unknown[] }[] = [];
  public readonly events: Row[] = [];
  public readonly versions: Row[] = [];
  public projection: Row | null = null;
  public boundTenant = tenantId;
  public extraReadRow: Row | null = null;
  public failTable: string | null = null;
  public unconfirmed = false;
  public dateRows = false;
  public async query(text: string, params: readonly unknown[] = []): Promise<{ rows: Row[] }> {
    this.calls.push({ text, params });
    if (text.includes('current_setting')) return { rows: [{ tenant_id: this.boundTenant }] };
    if (text.startsWith('SELECT pg_advisory')) return { rows: [{}] };
    if (text.startsWith('SELECT *')) {
      const rows = text.includes('document_event') ? this.events : this.versions;
      return {
        rows: [...rows, ...(this.extraReadRow === null ? [] : [this.extraReadRow])].map((row) =>
          this.dateRows ? driverRow(row) : { ...row },
        ),
      };
    }
    const match = /^INSERT INTO documents\.(\w+) \(([^)]+)\)/.exec(text);
    if (match === null) throw new Error('unrecognized SQL');
    const table = match[1];
    if (table === this.failTable) throw new Error('injected SQL failure; caller must rollback');
    const columns = (match[2] ?? '').split(',');
    const row = Object.fromEntries(columns.map((column, i) => [column, params[i]]));
    if (this.unconfirmed) return { rows: [] };
    if (table === 'document_event') this.events.push(row);
    else if (table === 'document_version') this.versions.push(row);
    else if (table === 'document_state') this.projection = row;
    else throw new Error('unexpected table');
    const key = /RETURNING (\w+)/.exec(text)?.[1] ?? '';
    return { rows: [{ [key]: row[key] }] };
  }
  public writes(): number {
    return this.calls.filter((c) => c.text.startsWith('INSERT')).length;
  }
}

describe('native document history repository (recording SQL only)', () => {
  it('locks even an absent document before full tenant-scoped histories are read', async () => {
    const sql = new RecordingSql();
    expect(await loadDocumentHistory(sql, tenantId, documentId)).toBeNull();
    expect(sql.calls.map((c) => c.text.split(' ')[1])).toEqual([
      "current_setting('practicehub.tenant_id',",
      'pg_advisory_xact_lock(hashtextextended($1,',
      '*',
      '*',
    ]);
    expect(sql.calls[1]?.params).toEqual([
      JSON.stringify(['documents.history', tenantId, documentId]),
    ]);
    for (const call of sql.calls.slice(2)) {
      expect(call.text).toContain('tenant_id=$1 AND document_id=$2');
      expect(call.params).toEqual([tenantId, documentId]);
    }
  });

  it('round trips native events, computes projection, and preserves source rows through signed versions', async () => {
    const sql = new RecordingSql();
    const first = await appendDocumentHistory(sql, batch());
    expect(first.state?.contentHash).toBe(hash);
    const originalRow = structuredClone(sql.versions[0]);
    const result = await appendDocumentHistory(
      sql,
      batch({
        expected: { eventIds: ['event-1'], versionEventIds: ['version-1'] },
        events: [],
        versions: [signed],
      }),
    );
    expect(result.versions.map((v) => [v.versionNo, v.superseded])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect(result.versions[1]?.signature).toEqual({
      ...signed.signature,
      signedAt: '2026-10-31T00:01:00.000Z',
    });
    expect(sql.versions[0]).toEqual(originalRow);
    expect(sql.versions[1]?.['esign_request_id']).toBe(signed.signature?.requestId);
    expect(sql.projection?.['last_event_id']).toBe('event-1');
    expect(
      sql.calls.some(
        (c) =>
          /\b(?:UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK)\b/.test(c.text) &&
          !c.text.includes('ON CONFLICT'),
      ),
    ).toBe(false);
    expect(sql.versions[0]?.['superseded']).toBeUndefined();
  });

  it('exact retries compare complete persisted payload and write nothing', async () => {
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch({ versions: [original, signed] }));
    const writes = sql.writes();
    const result = await appendDocumentHistory(sql, batch({ versions: [original, signed] }));
    expect(result.versions).toHaveLength(2);
    expect(sql.writes()).toBe(writes);
  });

  it('refuses same identity with changed requestId, rather than calling it an exact retry', async () => {
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch({ versions: [original, signed] }));
    const changed = { ...signed, signature: { ...signature, requestId: 'different-request' } };
    const count = sql.writes();
    await expect(
      appendDocumentHistory(sql, batch({ versions: [original, changed] })),
    ).rejects.toThrow('conflicting version retry');
    expect(sql.writes()).toBe(count);
  });

  it('refuses changed event payload on retry', async () => {
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch());
    const count = sql.writes();
    await expect(
      appendDocumentHistory(sql, batch({ events: [{ ...receipt, pageCount: 2 }] })),
    ).rejects.toThrow('conflicting event retry');
    expect(sql.writes()).toBe(count);
  });

  it('stale writers lose before INSERT and cannot overwrite authoritative history', async () => {
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch());
    const count = sql.writes();
    await expect(
      appendDocumentHistory(sql, batch({ events: [], versions: [signed] })),
    ).rejects.toThrow('stale document history');
    expect(sql.writes()).toBe(count);
  });

  it('a competing initial append reads only after the transaction lock, then refuses stale state', async () => {
    const sql = new RecordingSql();
    let release = (): void => {
      throw new Error('gate not initialized');
    };
    const committed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    const second: DocumentHistorySql = {
      async query(text, params) {
        if (text.startsWith('SELECT pg_advisory')) {
          waiting = true;
          await committed;
        }
        return sql.query(text, params);
      },
    };
    const firstAppend = appendDocumentHistory(sql, batch());
    const competingAppend = appendDocumentHistory(
      second,
      batch({
        events: [{ ...receipt, documentEventId: 'different-event' }],
        versions: [],
      }),
    );
    await firstAppend;
    expect(waiting).toBe(true);
    const writes = sql.writes();
    release();
    await expect(competingAppend).rejects.toThrow('stale document history');
    expect(sql.writes()).toBe(writes);
    // This models lock waiting only; PostgreSQL scheduling/isolation is NOT tested.
  });

  it.each(['tenant', 'document'] as const)(
    'refuses foreign %s input before queries',
    async (field) => {
      const sql = new RecordingSql();
      const event = {
        ...receipt,
        ...(field === 'tenant'
          ? { tenantId: 'riverbend-synthetic' }
          : { documentId: 'other-document' }),
      };
      await expect(appendDocumentHistory(sql, batch({ events: [event] }))).rejects.toThrow(
        'foreign',
      );
      expect(sql.calls).toHaveLength(0);
    },
  );

  it('refuses a mismatched bound tenant before lock/history reads', async () => {
    const sql = new RecordingSql();
    sql.boundTenant = 'riverbend-synthetic';
    await expect(loadDocumentHistory(sql, tenantId, documentId)).rejects.toThrow('same-tenant');
    expect(sql.calls).toHaveLength(1);
  });

  it('defensively refuses foreign result rows even if a transport violates SQL scoping', async () => {
    const sql = new RecordingSql();
    sql.extraReadRow = {
      tenant_id: 'riverbend-synthetic',
      document_id: documentId,
      synthetic: true,
    };
    await expect(loadDocumentHistory(sql, tenantId, documentId)).rejects.toThrow('foreign');
  });

  it('legacy missing signature identity refuses without guessed backfill or writes', async () => {
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch({ versions: [original, signed] }));
    const legacy = sql.versions[1];
    if (legacy === undefined) throw new Error('missing signed test row');
    legacy['esign_request_id'] = null;
    const count = sql.writes();
    await expect(loadDocumentHistory(sql, tenantId, documentId)).rejects.toThrow(
      'incomplete legacy signature evidence',
    );
    expect(sql.writes()).toBe(count);
  });

  it.each(['', 'request with spaces / unicode é', 'request:one'])(
    'preserves native requestId %j verbatim',
    async (requestId) => {
      const sql = new RecordingSql();
      const result = await appendDocumentHistory(
        sql,
        batch({
          versions: [original, { ...signed, signature: { ...signature, requestId } }],
        }),
      );
      expect(result.versions[1]?.signature?.requestId).toBe(requestId);
    },
  );

  it('validates the full batch before writes: missing correction reason', async () => {
    const sql = new RecordingSql();
    await expect(
      appendDocumentHistory(
        sql,
        batch({
          versions: [
            original,
            {
              ...original,
              versionEventId: 'version-2',
              versionNo: 2,
              kind: 'correction',
              supersedesVersionNo: 1,
            },
          ],
        }),
      ),
    ).rejects.toThrow('reason');
    expect(sql.writes()).toBe(0);
  });

  it('refuses signature version mismatch even before the separately owned PKG105 install', async () => {
    const sql = new RecordingSql();
    await expect(
      appendDocumentHistory(
        sql,
        batch({
          versions: [
            original,
            {
              ...signed,
              signature: { ...signature, versionNo: 3 },
            },
          ],
        }),
      ),
    ).rejects.toThrow('scope/version');
    expect(sql.writes()).toBe(0);
  });

  it('preserves disagreement beside original and folds lifecycle projection from actual events', async () => {
    const sql = new RecordingSql();
    const unmatched: DocumentEventInput = {
      tenantId,
      documentId,
      documentEventId: 'event-2',
      eventType: 'auto_match_failed',
      actorRef: receipt.actorRef,
      occurredAt: receipt.occurredAt,
      holdUntil: '2026-11-30T00:00:00Z',
      synthetic: true,
    };
    const filed: DocumentEventInput = {
      tenantId,
      documentId,
      actorRef: receipt.actorRef,
      occurredAt: receipt.occurredAt,
      documentEventId: 'event-3',
      eventType: 'filed',
      synthetic: true,
      matchedPersonRef: 'synthetic-person:one',
      evidenceRef: 'synthetic-evidence:one',
    };
    const result = await appendDocumentHistory(
      sql,
      batch({
        events: [receipt, unmatched, filed],
        versions: [
          original,
          {
            ...original,
            versionEventId: 'version-2',
            versionNo: 2,
            kind: 'statement-of-disagreement',
            concernsVersionNo: 1,
          },
        ],
      }),
    );
    expect(result.state?.status).toBe('filed');
    expect(sql.projection?.['hold_until']).toBe('2026-11-30T00:00:00.000Z');
    expect(result.versions[0]?.superseded).toBe(false);
    expect(result.events.map((e) => e.documentEventId)).toEqual(['event-1', 'event-2', 'event-3']);
    expect(appendDocumentEvent([], receipt).event.resultingStatus).toBe('received');
  });

  it('rejects duplicate identities and version numbers before writing', async () => {
    const sql = new RecordingSql();
    await expect(appendDocumentHistory(sql, batch({ events: [receipt, receipt] }))).rejects.toThrow(
      'duplicate',
    );
    await expect(
      appendDocumentHistory(
        sql,
        batch({ versions: [original, { ...original, versionEventId: 'another-id' }] }),
      ),
    ).rejects.toThrow('reused version');
    expect(sql.writes()).toBe(0);
  });

  it('propagates SQL failure and leaves rollback with the caller, without retry/commit', async () => {
    const sql = new RecordingSql();
    sql.failTable = 'document_version';
    await expect(appendDocumentHistory(sql, batch())).rejects.toThrow('caller must rollback');
    expect(sql.events).toHaveLength(1); // fake has no transactions; never claim atomic DB proof
    expect(sql.calls.some((c) => /^(BEGIN|COMMIT|ROLLBACK)/.test(c.text))).toBe(false);
    expect(
      sql.calls.filter((c) => c.text.startsWith('INSERT INTO documents.document_version')),
    ).toHaveLength(1);
  });

  it('requires SQL insertion confirmation and never writes raw bytes or other schemas', async () => {
    const sql = new RecordingSql();
    sql.unconfirmed = true;
    await expect(appendDocumentHistory(sql, batch())).rejects.toThrow('not confirmed');
    for (const call of sql.calls.filter((c) => c.text.startsWith('INSERT'))) {
      expect(call.text).toMatch(
        /^INSERT INTO documents\.(document_event|document_version|document_state) /,
      );
      expect(call.text).not.toContain('bytea');
      expect(call.text).not.toMatch(/\bbytes\b/);
    }
  });

  it('reads node-pg Date rows as canonical instants and still recognizes an exact retry', async () => {
    // what_bug_this_catches: an instant reader that accepts strings only passes every string-backed case and fails on the first real pg read.
    const sql = new RecordingSql();
    sql.dateRows = true;
    const input = batch({ events: [receipt, unmatchedEvent], versions: [original, signed] });
    const first = await appendDocumentHistory(sql, input);
    expect(first.events[0]?.occurredAt).toBe('2026-10-31T00:00:00.000Z');
    expect(first.events[1]?.holdUntil).toBe('2026-11-30T00:00:00.000Z');
    expect(first.versions[1]?.occurredAt).toBe('2026-10-31T00:00:00.000Z');
    expect(first.versions[1]?.signature?.signedAt).toBe('2026-10-31T00:01:00.000Z');
    const writes = sql.writes();
    expect(await appendDocumentHistory(sql, input)).toEqual(first);
    expect(sql.writes()).toBe(writes);
  });

  it.each([
    ['requestId', { ...signed, signature: { ...signature, requestId: undefined } }],
    ['signature', { ...signed, signature: undefined }],
  ])('refuses a new signed version missing %s before any write', async (_missing, version) => {
    // what_bug_this_catches: only the load side refusing a missing request identity, so a new signed row is written without one.
    const sql = new RecordingSql();
    await expect(
      appendDocumentHistory(
        sql,
        batch({
          versions: [original, version as unknown as DocumentVersionInput],
        }),
      ),
    ).rejects.toThrow('requestId is required');
    expect(sql.writes()).toBe(0);
  });

  it('pins the fold-order query text; the actual sort stays a PostgreSQL-step item', async () => {
    // what_bug_this_catches: dropping the lifecycle CASE from the query. The fake ignores ORDER BY, so this proves the text only, never the sort.
    const sql = new RecordingSql();
    await loadDocumentHistory(sql, tenantId, documentId);
    const text = sql.calls.find((c) => c.text.includes('FROM documents.document_event'))?.text;
    expect(text?.replace(/\s+/g, ' ')).toContain(
      "ORDER BY CASE event_type WHEN 'received' THEN 0 WHEN 'auto_match_failed' THEN 1 " +
        "WHEN 'quarantined' THEN 1 ELSE 2 END, occurred_at, document_event_id",
    );
  });

  it.each([
    ['esign_request_id', 'stray-request'],
    ['esign_signer_refs', ['synthetic-person:one']],
    ['esign_method', 'click-to-sign'],
    ['esign_certificate_hash', 'b'.repeat(64)],
    ['esign_signed_at', '2026-10-31T00:01:00.000Z'],
    ['esign_evidence_ref', 'synthetic-evidence:one'],
  ])(
    'refuses %s on a non-signature row rather than silently dropping it',
    async (column, value) => {
      // what_bug_this_catches: the loader discarding stored signature columns because the row kind does not read them.
      const sql = new RecordingSql();
      await appendDocumentHistory(sql, batch());
      const row = sql.versions[0];
      if (row === undefined) throw new Error('missing original test row');
      row[column] = value;
      const count = sql.writes();
      await expect(loadDocumentHistory(sql, tenantId, documentId)).rejects.toThrow(
        'signature columns on non-signature row',
      );
      expect(sql.writes()).toBe(count);
    },
  );

  it('round trips quarantined and disposed events through their stored columns', async () => {
    // what_bug_this_catches: an eventFields mapping lost for quarantine or disposition, which no filed-path case reaches.
    const sql = new RecordingSql();
    const disposed: DocumentEventInput = {
      tenantId,
      documentId,
      documentEventId: 'event-3',
      eventType: 'disposition_decided',
      actorRef: receipt.actorRef,
      occurredAt: receipt.occurredAt,
      synthetic: true,
      disposition: 'destroyed',
      evidenceRef: 'synthetic-evidence:one',
    };
    await appendDocumentHistory(sql, batch({ events: [receipt, quarantinedEvent, disposed] }));
    expect(sql.events[1]?.['quarantine_reason']).toBe('suspected-misdirection');
    expect(sql.events[1]?.['observed_attribute_names']).toEqual(['sender-fax', 'mrn']);
    expect(sql.events[2]?.['disposition']).toBe('destroyed');
    const loaded = await loadDocumentHistory(sql, tenantId, documentId);
    expect(loaded?.events[1]).toMatchObject({
      quarantineReason: 'suspected-misdirection',
      observedAttributeNames: ['sender-fax', 'mrn'],
    });
    expect(loaded?.events[2]?.disposition).toBe('destroyed');
    expect(loaded?.state).toMatchObject({
      status: 'disposed',
      disposition: 'destroyed',
      quarantineReason: 'suspected-misdirection',
    });
  });

  it('round trips a redirected event through its stored column', async () => {
    // what_bug_this_catches: losing redirect_target, which the terminal redirected event depends on when reloaded.
    const sql = new RecordingSql();
    const redirected: DocumentEventInput = {
      tenantId,
      documentId,
      documentEventId: 'event-3',
      eventType: 'redirected',
      actorRef: receipt.actorRef,
      occurredAt: receipt.occurredAt,
      synthetic: true,
      redirectTarget: 'synthetic-partner:one',
    };
    await appendDocumentHistory(sql, batch({ events: [receipt, unmatchedEvent, redirected] }));
    expect(sql.events[2]?.['redirect_target']).toBe('synthetic-partner:one');
    const loaded = await loadDocumentHistory(sql, tenantId, documentId);
    expect(loaded?.events[2]?.redirectTarget).toBe('synthetic-partner:one');
    expect(loaded?.state).toMatchObject({
      status: 'redirected',
      redirectTarget: 'synthetic-partner:one',
    });
  });

  it('reads a defaulted empty partition_tags on a non-received event as absent, so filing audits a persisted quarantine', async () => {
    // what_bug_this_catches: the NOT NULL DEFAULT '{}' column reading back as [] on a later event, which the installed audit guard refuses, so file() fails on any persisted quarantine.
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch({ events: [receipt, quarantinedEvent, filedEvent] }));
    expect(sql.events[1]?.['partition_tags']).toEqual([]);
    const loaded = await loadDocumentHistory(sql, tenantId, documentId);
    if (loaded === null) throw new Error('missing history');
    expect(loaded.events[1]).not.toHaveProperty('partitionTags');
    expect(loaded.events[2]).not.toHaveProperty('partitionTags');
    const filed = loaded.events[2];
    if (filed === undefined) throw new Error('missing filed event');
    expect(documentFiledAuditInput(filed, 'allow', loaded.events).detail['content-hash']).toBe(
      hash,
    );
  });

  it('keeps partition tags on a received event and carries them into the filing audit', async () => {
    // what_bug_this_catches: widening the empty-tag rule so a received event loses tags, or its present empty value, on read-back.
    const sql = new RecordingSql();
    const tagged: DocumentEventInput = { ...receipt, partitionTags: ['part2'] };
    await appendDocumentHistory(sql, batch({ events: [tagged, quarantinedEvent, filedEvent] }));
    const loaded = await loadDocumentHistory(sql, tenantId, documentId);
    if (loaded === null) throw new Error('missing history');
    expect(loaded.events[0]?.partitionTags).toEqual(['part2']);
    const filed = loaded.events[2];
    if (filed === undefined) throw new Error('missing filed event');
    expect(documentFiledAuditInput(filed, 'allow', loaded.events).partitionTags).toEqual(['part2']);
    const untagged = new RecordingSql();
    await appendDocumentHistory(untagged, batch());
    expect(
      (await loadDocumentHistory(untagged, tenantId, documentId))?.events[0]?.partitionTags,
    ).toEqual([]);
  });

  it('still recognizes an exact retry of a non-received event with no partitionTags key', async () => {
    // what_bug_this_catches: the read-side rule breaking the retry compare, which normalizes both sides through toRow.
    const sql = new RecordingSql();
    const input = batch({ events: [receipt, quarantinedEvent] });
    const first = await appendDocumentHistory(sql, input);
    const writes = sql.writes();
    expect(await appendDocumentHistory(sql, input)).toEqual(first);
    expect(sql.writes()).toBe(writes);
    await expect(
      appendDocumentHistory(
        sql,
        batch({
          events: [receipt, { ...quarantinedEvent, quarantineReason: 'unsolicited' }],
        }),
      ),
    ).rejects.toThrow('conflicting event retry');
    expect(sql.writes()).toBe(writes);
  });

  it('projects quarantine and redirect columns into document_state', async () => {
    // what_bug_this_catches: project() losing a state column while the event log and the fold stay right, so staff read a blank quarantine or redirect.
    const quarantine = new RecordingSql();
    await appendDocumentHistory(quarantine, batch({ events: [receipt, quarantinedEvent] }));
    expect(quarantine.projection).toMatchObject({
      status: 'quarantined',
      quarantine_reason: 'suspected-misdirection',
      observed_attribute_names: ['sender-fax', 'mrn'],
    });
    const redirect = new RecordingSql();
    const redirected: DocumentEventInput = {
      tenantId,
      documentId,
      documentEventId: 'event-3',
      eventType: 'redirected',
      actorRef: receipt.actorRef,
      occurredAt: receipt.occurredAt,
      synthetic: true,
      redirectTarget: 'synthetic-partner:one',
    };
    await appendDocumentHistory(redirect, batch({ events: [receipt, unmatchedEvent, redirected] }));
    expect(redirect.projection).toMatchObject({
      status: 'redirected',
      redirect_target: 'synthetic-partner:one',
    });
  });

  it('pins version order in the query text; the actual sort stays a PostgreSQL-step item', async () => {
    // what_bug_this_catches: dropping ORDER BY version_no. The fake ignores ORDER BY, so this proves the text only, never the sort.
    const sql = new RecordingSql();
    await loadDocumentHistory(sql, tenantId, documentId);
    const text = sql.calls.find((c) => c.text.includes('FROM documents.document_version'))?.text;
    expect(text?.replace(/\s+/g, ' ')).toContain('ORDER BY version_no');
  });

  it.each([
    [
      'auto_match_failed and redirected',
      unmatchedEvent,
      {
        tenantId,
        documentId,
        documentEventId: 'event-3',
        eventType: 'redirected',
        actorRef: receipt.actorRef,
        occurredAt: receipt.occurredAt,
        synthetic: true,
        redirectTarget: 'synthetic-partner:one',
      },
    ],
    [
      'quarantined and disposition_decided',
      quarantinedEvent,
      {
        tenantId,
        documentId,
        documentEventId: 'event-3',
        eventType: 'disposition_decided',
        actorRef: receipt.actorRef,
        occurredAt: receipt.occurredAt,
        synthetic: true,
        disposition: 'destroyed',
        evidenceRef: 'synthetic-evidence:one',
      },
    ],
  ] as const)('reads no partitionTags key on %s', async (_types, middle, last) => {
    // what_bug_this_catches: narrowing the empty-tag rule to the event types the staff journey happens to reach.
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch({ events: [receipt, middle, last] }));
    const loaded = await loadDocumentHistory(sql, tenantId, documentId);
    expect(loaded?.events[1]).not.toHaveProperty('partitionTags');
    expect(loaded?.events[2]).not.toHaveProperty('partitionTags');
  });

  it('refuses a retry whose partition tags differ from the stored receipt', async () => {
    // what_bug_this_catches: the retry compare ignoring tags, so a changed privacy partition passes as an exact retry.
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch());
    const writes = sql.writes();
    await expect(
      appendDocumentHistory(
        sql,
        batch({
          events: [{ ...receipt, partitionTags: ['part2'] }],
        }),
      ),
    ).rejects.toThrow('conflicting event retry');
    expect(sql.writes()).toBe(writes);
  });

  it('leaves non-empty stored tags on a non-received event visible, so the filing audit still refuses them', async () => {
    // what_bug_this_catches: dropping every partition_tags value on later events, which would hide a real integrity violation.
    const sql = new RecordingSql();
    await appendDocumentHistory(sql, batch({ events: [receipt, quarantinedEvent, filedEvent] }));
    const row = sql.events[1];
    if (row === undefined) throw new Error('missing quarantined row');
    row['partition_tags'] = ['chd'];
    const loaded = await loadDocumentHistory(sql, tenantId, documentId);
    if (loaded === null) throw new Error('missing history');
    expect(loaded.events[1]?.partitionTags).toEqual(['chd']);
    const filed = loaded.events[2];
    if (filed === undefined) throw new Error('missing filed event');
    expect(() => documentFiledAuditInput(filed, 'allow', loaded.events)).toThrow(
      'belongs only to the received event',
    );
  });
});

describe('0075 SQL construction only (NOT executed on PostgreSQL)', () => {
  const up = readFileSync(
    new URL('../migrations/0075-documents-esign-request-id.sql', import.meta.url),
    'utf8',
  );
  const down = readFileSync(
    new URL('../migrations/0075-documents-esign-request-id.rollback.sql', import.meta.url),
    'utf8',
  );
  it('adds identity without backfill or new grammar, preserving legacy evidence with NOT VALID', () => {
    expect(up).toContain('ADD COLUMN IF NOT EXISTS esign_request_id text');
    expect(up).toContain("kind = 'esign-execution' AND esign_request_id IS NOT NULL");
    expect(up).toContain("kind <> 'esign-execution' AND esign_request_id IS NULL");
    expect(up).toContain('NOT VALID');
    expect(up.replace(/--[^\n]*/g, '')).not.toMatch(
      /\b(?:UPDATE|DELETE|INSERT|DROP|GRANT|REVOKE)\b/,
    );
    expect(up).not.toContain('esign_request_id ~');
  });
  it('rollback refuses to destroy evidence', () => {
    expect(down).toContain('RAISE EXCEPTION');
    expect(down).not.toMatch(/\bDROP\b/);
  });
});

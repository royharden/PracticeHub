import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryBlobStore } from './blob.js';
import { appendDocumentEvent, documentFiledAuditInput, receiveDocument } from './document.js';
import type { PartitionTag } from './document.js';
import * as documents from './document.js';
import { observeDocumentFiledAuditInput } from './document-filed-audit-observation.js';

const known = 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb';
const refusal = { status: 'refused', code: 'invalid-audit' };

function filedFixture(tags?: readonly PartitionTag[]) {
  const received = receiveDocument(new InMemoryBlobStore(), [], {
    documentEventId: 'synthetic-received',
    tenantId: 'synthetic-tenant',
    documentId: 'synthetic-document',
    source: 'portal_upload',
    bytes: 'a',
    mediaType: 'text/plain',
    pageCount: 1,
    actorRef: 'synthetic-intake',
    occurredAt: '2026-01-01T00:00:00Z',
    ...(tags === undefined ? {} : { partitionTags: tags }),
    synthetic: true,
  });
  return appendDocumentEvent(received.log, {
    documentEventId: 'synthetic-filed',
    tenantId: 'synthetic-tenant',
    documentId: 'synthetic-document',
    eventType: 'filed',
    actorRef: 'synthetic-actor',
    occurredAt: '2026-01-01T00:01:00Z',
    matchedPersonRef: 'synthetic-person',
    evidenceRef: 'synthetic-evidence',
    synthetic: true,
  });
}

describe('document filed audit observation with explicit authoritative log', () => {
  afterEach(() => vi.restoreAllMocks());

  it('calls the real producer with the filed event and log, preserving the original byte hash', () => {
    const { event, log } = filedFixture();
    const audit = documentFiledAuditInput(event, 'allow', log);
    const producer = vi.spyOn(documents, 'documentFiledAuditInput');
    const before = structuredClone({ event, log });
    const result = observeDocumentFiledAuditInput(event, 'allow', log);
    expect(audit.detail['content-hash']).toBe(known);
    expect(result).toEqual({
      status: 'observed',
      stream: 'access',
      action: 'document-filed',
      decision: 'allow',
      reason: 'operations',
      actorRef: 'synthetic-actor',
      occurredAt: '2026-01-01T00:01:00Z',
      subjectRef: 'synthetic-person',
      documentId: 'synthetic-document',
      contentHash: known,
    });
    expect(producer).toHaveBeenCalledExactlyOnceWith(event, 'allow', log);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result).not.toHaveProperty('detail');
    expect(result).not.toHaveProperty('message');
    expect({ event, log }).toEqual(before);
    expect(event).not.toHaveProperty('contentHash');
    expect(observeDocumentFiledAuditInput.length).toBe(3);
  });

  it('records deny and freezes a copied tag list from the receipt', () => {
    const tags: PartitionTag[] = ['part2'];
    const { event, log } = filedFixture(tags);
    const before = structuredClone({ event, log });
    const result = observeDocumentFiledAuditInput(event, 'deny', log);
    expect(result).toMatchObject({
      status: 'observed',
      decision: 'deny',
      contentHash: known,
      partitionTags: ['part2'],
    });
    expect({ event, log }).toEqual(before);
    expect(event).not.toHaveProperty('partitionTags');
    if (result.status !== 'observed') throw new Error('expected observed audit');
    expect(Object.isFrozen(result.partitionTags)).toBe(true);
    tags.push('chd');
    expect(result.partitionTags).toEqual(['part2']);
  });

  it('refuses the former two-argument call instead of returning blob:unknown', () => {
    const { event } = filedFixture();
    expect(observeDocumentFiledAuditInput(event, 'allow', undefined)).toEqual(refusal);
  });

  it.each(['received', 'auto_match_failed', 'quarantined', 'disposition_decided', 'redirected'])(
    'refuses a non-filed %s identity without exception text',
    (eventType) => {
      const { event, log } = filedFixture();
      const result = observeDocumentFiledAuditInput({ ...event, eventType }, 'allow', log);
      expect(result).toEqual(refusal);
      expect(Object.isFrozen(result)).toBe(true);
    },
  );

  it.each([
    ['missing-event-id', { documentEventId: undefined }],
    ['tenant', { tenantId: 'Synthetic-tenant' }],
    ['empty-document', { documentId: '' }],
    ['long-document', { documentId: 'a'.repeat(65) }],
    ['actor', { actorRef: 'Synthetic-actor' }],
    ['person', { matchedPersonRef: 'Not A Ref' }],
    ['missing-person', { matchedPersonRef: undefined }],
    ['missing-evidence', { evidenceRef: undefined }],
    ['date', { occurredAt: '2026-01-01' }],
    ['offset', { occurredAt: '2026-01-01T00:00:00+00:00' }],
    ['upper-hash', { contentHash: known.toUpperCase() }],
    ['injected-hash', { contentHash: known }],
    ['synthetic', { synthetic: false }],
    ['tag-phi', { partitionTags: ['phi'] }],
    ['tag-part', { partitionTags: ['Part2'] }],
    ['resulting-status', { resultingStatus: 'received' }],
  ])('refuses invalid or conflicting filed %s', (_label, overrides) => {
    const { event, log } = filedFixture();
    const candidate = { ...event, ...overrides };
    const before = structuredClone({ candidate, log });
    const result = observeDocumentFiledAuditInput(candidate, 'allow', log);
    expect(result).toEqual(refusal);
    expect(Object.isFrozen(result)).toBe(true);
    expect({ candidate, log }).toEqual(before);
  });

  it.each(['missing', 'foreign-tenant', 'foreign-document', 'missing-hash', 'conflicting-anchor'])(
    'refuses %s receipt context',
    (kind) => {
      const { event, log } = filedFixture();
      const altered = log.map((entry) =>
        entry.eventType !== 'received'
          ? entry
          : {
              ...entry,
              ...(kind === 'foreign-tenant' ? { tenantId: 'another-tenant' } : {}),
              ...(kind === 'foreign-document' ? { documentId: 'another-document' } : {}),
              ...(kind === 'missing-hash' ? { contentHash: undefined } : {}),
              ...(kind === 'conflicting-anchor'
                ? { blobRef: `blob://documents/${'f'.repeat(64)}` }
                : {}),
            },
      );
      const context = kind === 'missing' ? [] : altered;
      const before = structuredClone(context);
      expect(observeDocumentFiledAuditInput(event, 'allow', context)).toEqual(refusal);
      expect(context).toEqual(before);
    },
  );

  it('refuses malformed unknown inputs and decisions before invoking the producer', () => {
    const { event, log } = filedFixture();
    const producer = vi.spyOn(documents, 'documentFiledAuditInput');
    expect(observeDocumentFiledAuditInput(null, 'allow', log)).toEqual(refusal);
    expect(observeDocumentFiledAuditInput(event, 'permit', log)).toEqual(refusal);
    expect(observeDocumentFiledAuditInput(event, 'allow', {})).toEqual(refusal);
    expect(observeDocumentFiledAuditInput(event, 'allow', [null])).toEqual(refusal);
    expect(producer).not.toHaveBeenCalled();
  });
});

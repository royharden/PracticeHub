import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { EventEnvelope } from '@practicehub/contracts';

import { observeOutboxInsertParams } from './outbox-insert-params-observation.js';
import { outboxColumns, outboxInsertParams } from './spine.js';

const omittedValues = [
  'synthetic-tenant',
  'synthetic-event',
  null,
  'synthetic.observed',
  'synthetic',
  'synthetic-aggregate',
  1,
  '2026-01-01T00:00:00Z',
  '2026-01-01T00:00:01Z',
  null,
  'synthetic',
  null,
  null,
  null,
  'synthetic-key',
  'none',
  null,
  null,
  null,
  null,
  '{"kind":"synthetic"}',
  true,
];

function envelope(overrides: Record<string, unknown> = {}): EventEnvelope<{ kind: string }> {
  return {
    eventId: 'synthetic-event',
    tenantId: 'synthetic-tenant',
    type: 'synthetic.observed',
    aggregate: { type: 'synthetic', id: 'synthetic-aggregate', version: 1 },
    occurredAt: '2026-01-01T00:00:00Z',
    recordedAt: '2026-01-01T00:00:01Z',
    source: { module: 'synthetic' },
    idempotencyKey: 'synthetic-key',
    dataClassification: 'none',
    payload: { kind: 'synthetic' },
    synthetic: true,
    ...overrides,
  } as EventEnvelope<{ kind: string }>;
}

function countedTenant(sample: EventEnvelope<{ kind: string }>): {
  readonly envelope: EventEnvelope<{ kind: string }>;
  readonly reads: () => number;
} {
  let reads = 0;
  const value: Record<string, unknown> = { ...sample };
  const tenantId = sample.tenantId;
  Object.defineProperty(value, 'tenantId', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return tenantId;
    },
  });
  return {
    envelope: value as unknown as EventEnvelope<{ kind: string }>,
    reads: () => reads,
  };
}

describe('outbox insert params observation', () => {
  it('calls the real helper and does not copy the column list', () => {
    const source = readFileSync(
      new URL('./outbox-insert-params-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('outboxInsertParams');
    expect(source).not.toContain('envelopeFromClaim');
    expect(source).not.toContain('buildEventEnvelope');
    expect(source).not.toContain('outboxColumns');
    expect(source).not.toContain('tenant_id');
  });

  it('observes omitted optionals as null in column order', () => {
    const row = envelope();
    const before = JSON.stringify(row);
    expect(() => outboxInsertParams(row)).not.toThrow();
    const result = observeOutboxInsertParams(row);
    expect(outboxColumns).toHaveLength(22);
    expect(result).toEqual({ status: 'observed', values: omittedValues });
    expect(result).toEqual({ status: 'observed', values: outboxInsertParams(row) });
    expect(Object.isFrozen(result)).toBe(true);
    if (result.status === 'observed') expect(Object.isFrozen(result.values)).toBe(true);
    expect(JSON.stringify(row)).toBe(before);
    const timed = envelope({ occurredAt: '2026-01-01T00:00:00.250Z' });
    expect(observeOutboxInsertParams(timed)).toEqual({
      status: 'observed',
      values: outboxInsertParams(timed),
    });
  });

  it('copies a legal entity, an effective instant, an actor, and a classification', () => {
    const row = envelope({
      legalEntityId: 'synthetic-entity',
      effectiveAt: '2026-01-02T00:00:00Z',
      source: { module: 'synthetic', actorRef: 'synthetic-actor' },
      dataClassification: 'demographic',
    });
    const before = JSON.stringify(row);
    expect(() => outboxInsertParams(row)).not.toThrow();
    const result = observeOutboxInsertParams(row);
    expect(result).toEqual({ status: 'observed', values: outboxInsertParams(row) });
    if (result.status !== 'observed') throw new Error('refused');
    expect(result.values[outboxColumns.indexOf('legal_entity_id')]).toBe('synthetic-entity');
    expect(result.values[outboxColumns.indexOf('effective_at')]).toBe('2026-01-02T00:00:00Z');
    expect(result.values[outboxColumns.indexOf('source_actor_ref')]).toBe('synthetic-actor');
    expect(result.values[outboxColumns.indexOf('data_classification')]).toBe('demographic');
    expect(result.values[outboxColumns.indexOf('payload')]).toBe('{"kind":"synthetic"}');
    expect(JSON.stringify(row)).toBe(before);
    for (const dataClassification of ['PHI', 'PHI-restricted', 'secret'] as const) {
      const classified = envelope({ dataClassification });
      expect(observeOutboxInsertParams(classified)).toEqual({
        status: 'observed',
        values: outboxInsertParams(classified),
      });
    }
  });

  it('refuses closed local cases before the helper reads the tenant id', () => {
    const samples: ReadonlyArray<readonly [EventEnvelope<{ kind: string }>, number]> = [
      [envelope({ synthetic: false }), 0],
      [envelope({ dataClassification: 'clinical' }), 0],
      [envelope({ occurredAt: '2026-01-01' }), 0],
      [envelope({ recordedAt: '2026-01-01 00:00:01Z' }), 0],
      [envelope({ effectiveAt: '2026-01-02' }), 0],
      [
        envelope({
          aggregate: { type: 'synthetic', id: 'synthetic-aggregate', version: 0 },
        }),
        0,
      ],
      [envelope({ eventId: '' }), 0],
      [envelope({ type: '' }), 0],
      [envelope({ source: { module: '' } }), 0],
      [envelope({ idempotencyKey: '' }), 0],
      [envelope({ tenantId: '' }), 1],
    ];
    const results = samples.map(([sample, reads]) => {
      expect(() => outboxInsertParams(sample)).not.toThrow();
      expect(outboxInsertParams(sample)).toHaveLength(22);
      const before = JSON.stringify(sample);
      const counted = countedTenant(sample);
      const result = observeOutboxInsertParams(counted.envelope);
      expect(counted.reads()).toBe(reads);
      expect(JSON.stringify(sample)).toBe(before);
      return result;
    });
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-outbox' });
      expect(Object.hasOwn(result, 'values')).toBe(false);
    }
  });
});

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  HistoryShellError,
  assertLiveEvidence,
  emptyHistoryShell,
  importHistoryBatch,
  importedHistoryClaims,
  importedHistoryProves,
  recordHistoryGap,
  recoverHistoryGap,
  type HistoryImportBatch,
  type HistoryShell,
  type ImportedMessageShell,
} from './history-shell.js';

const TENANT = 'northwind-synthetic';
const SOURCE = 'legacy-inbox-sim';
const THREAD = 'ext-thread:syn-0001';

function sha(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function message(ref: string, observedAt: string, sourceSeq: number | null): ImportedMessageShell {
  return {
    externalMessageRef: ref,
    observedAt,
    contentRef: sha(`synthetic body ${ref}`),
    direction: 'inbound',
    sourceSeq,
    sourceStatus: 'delivered',
  };
}

function shell(): HistoryShell {
  return emptyHistoryShell({
    tenantId: TENANT,
    sourceSystem: SOURCE,
    externalThreadRef: THREAD,
    evidenceRef: 'evidence:syn-thread-discovered',
  });
}

function batch(overrides: Partial<HistoryImportBatch> = {}): HistoryImportBatch {
  return {
    tenantId: TENANT,
    sourceSystem: SOURCE,
    externalThreadRef: THREAD,
    importBatchRef: 'batch-001',
    evidenceRef: 'evidence:syn-batch-001',
    importedAt: '2026-03-05T12:00:00.000Z',
    completeness: 'complete',
    completenessEvidenceRef: null,
    messages: [
      message('m-3', '2026-03-01T10:03:00.000Z', 3),
      message('m-1', '2026-03-01T10:01:00.000Z', 1),
      message('m-2', '2026-03-01T10:02:00.000Z', 2),
    ],
    ...overrides,
  };
}

describe('history shell import', () => {
  it('WP-044 history shell / REQ-COMM-003 EX1: records source refs, observed times, immutable content refs and batch evidence', () => {
    const result = importHistoryBatch(shell(), batch());
    expect(result.outcome).toBe('imported');
    expect(result.shell.completeness).toBe('complete');
    expect(result.shell.imports.map((i) => [i.importBatchRef, i.evidenceRef])).toEqual([
      ['batch-001', 'evidence:syn-batch-001'],
    ]);
    expect(result.shell.completenessEvidenceRefs).toEqual([
      'evidence:syn-thread-discovered',
      'evidence:syn-batch-001',
    ]);
    expect(result.shell.messages[0]).toMatchObject({
      externalMessageRef: 'm-1',
      contentRef: sha('synthetic body m-1'),
      importBatchRef: 'batch-001',
    });
  });

  it('WP-044 history shell: partial and unknown completeness require evidence', () => {
    for (const completeness of ['partial', 'unknown'] as const) {
      expect(() => importHistoryBatch(shell(), batch({ completeness }))).toThrow(HistoryShellError);
      const ok = importHistoryBatch(
        shell(),
        batch({ completeness, completenessEvidenceRef: `evidence:syn-${completeness}` }),
      );
      expect(ok.shell.completeness).toBe(completeness);
      expect(ok.shell.completenessEvidenceRefs).toContain(`evidence:syn-${completeness}`);
    }
  });

  it('WP-044 history shell: a duplicate import is idempotent; a conflicting re-import is refused', () => {
    const first = importHistoryBatch(shell(), batch());
    const again = importHistoryBatch(first.shell, batch());
    expect(again).toEqual({ outcome: 'duplicate', shell: first.shell, added: 0 });
    expect(again.shell).toBe(first.shell);
    const reordered = importHistoryBatch(
      first.shell,
      batch({ messages: [...batch().messages].reverse() }),
    );
    expect(reordered.outcome).toBe('duplicate');
    expect(() =>
      importHistoryBatch(
        first.shell,
        batch({ messages: [message('m-9', '2026-03-01T11:00:00.000Z', 9)] }),
      ),
    ).toThrow(HistoryShellError);
  });

  it('WP-044 history shell: imported content is immutable across batches', () => {
    const first = importHistoryBatch(shell(), batch());
    const overlap = importHistoryBatch(
      first.shell,
      batch({
        importBatchRef: 'batch-002',
        messages: [message('m-2', '2026-03-01T10:02:00.000Z', 2)],
      }),
    );
    expect(overlap).toMatchObject({ outcome: 'imported', added: 0 });
    expect(overlap.shell.messages).toHaveLength(3);
    expect(() =>
      importHistoryBatch(
        first.shell,
        batch({
          importBatchRef: 'batch-003',
          messages: [
            { ...message('m-2', '2026-03-01T10:02:00.000Z', 2), contentRef: sha('rewritten') },
          ],
        }),
      ),
    ).toThrow(HistoryShellError);
    expect(() =>
      importHistoryBatch(
        shell(),
        batch({
          messages: [
            { ...message('m-1', '2026-03-01T10:01:00.000Z', 1), contentRef: 'body:inline' },
          ],
        }),
      ),
    ).toThrow(HistoryShellError);
  });

  it('WP-044 history shell: out-of-order source messages order by observed time without rewriting', () => {
    const skewed = batch({
      messages: [
        message('m-a', '2026-03-01T10:05:00.000Z', 1),
        message('m-b', '2026-03-01T10:01:00.000Z', 7),
        message('m-c', '2026-03-01T10:03:00.000Z', 2),
      ],
    });
    const result = importHistoryBatch(shell(), skewed);
    expect(result.shell.messages.map((m) => m.externalMessageRef)).toEqual(['m-b', 'm-c', 'm-a']);
    expect(result.shell.messages.map((m) => m.sourceSeq)).toEqual([7, 2, 1]);
    expect(result.shell.messages[0]).toEqual({
      ...skewed.messages[1],
      importBatchRef: 'batch-001',
    });
  });

  it('WP-044 history shell: a batch for another tenant, source or thread is refused', () => {
    expect(() => importHistoryBatch(shell(), batch({ tenantId: 'southwind-synthetic' }))).toThrow(
      HistoryShellError,
    );
    expect(() =>
      importHistoryBatch(shell(), batch({ externalThreadRef: 'ext-thread:other' })),
    ).toThrow(HistoryShellError);
  });
});

describe('history gaps', () => {
  const gap = {
    gapRef: 'gap-001',
    from: '2026-03-01T11:00:00.000Z',
    to: '2026-03-01T12:00:00.000Z',
    evidenceRef: 'evidence:syn-export-gap',
  };

  it('WP-044 history shell: a recorded gap shows the history as partial', () => {
    const gapped = recordHistoryGap(importHistoryBatch(shell(), batch()).shell, gap);
    expect(gapped.completeness).toBe('partial');
    expect(gapped.completenessEvidenceRefs).toContain('evidence:syn-export-gap');
  });

  it('WP-044 history shell: gap recovery appends evidence and never rewrites held messages', () => {
    const base = recordHistoryGap(importHistoryBatch(shell(), batch()).shell, gap);
    const recovered = recoverHistoryGap(
      base,
      'gap-001',
      batch({
        importBatchRef: 'batch-gap-001',
        evidenceRef: 'evidence:syn-gap-recovery',
        messages: [message('m-gap', '2026-03-01T11:30:00.000Z', 4)],
      }),
    );
    expect(recovered.shell.gaps).toEqual([
      { ...gap, state: 'recovered', recoveryEvidenceRefs: ['evidence:syn-gap-recovery'] },
    ]);
    expect(recovered.shell.completeness).toBe('complete');
    expect(recovered.shell.completenessEvidenceRefs).toEqual([
      ...base.completenessEvidenceRefs,
      'evidence:syn-gap-recovery',
    ]);
    expect(recovered.shell.messages.slice(0, 3)).toEqual(base.messages);
    expect(recovered.shell.messages.map((m) => m.externalMessageRef)).toEqual([
      'm-1',
      'm-2',
      'm-3',
      'm-gap',
    ]);
    expect(() =>
      recoverHistoryGap(
        base,
        'gap-001',
        batch({
          importBatchRef: 'batch-x',
          messages: [message('m-out', '2026-03-01T13:00:00.000Z', 5)],
        }),
      ),
    ).toThrow(HistoryShellError);
  });
});

describe('imported history is never proof', () => {
  it('REQ-COMM-016 EX1 / REQ-COMM-004 EX1: imported state never proves consent, delivery, identity, closure or handoff context', () => {
    const complete = importHistoryBatch(shell(), batch()).shell;
    expect(complete.completeness).toBe('complete');
    for (const claim of importedHistoryClaims) {
      expect(importedHistoryProves(complete, claim)).toEqual({
        claim,
        proven: false,
        completeness: 'complete',
        reason: 'imported-history-is-not-live-evidence',
      });
    }
  });

  it('REQ-COMM-030 EX1: imported history offered as live consent or delivery evidence is refused', () => {
    for (const claim of importedHistoryClaims) {
      expect(() =>
        assertLiveEvidence({ origin: 'imported-history', ref: 'batch-001' }, claim),
      ).toThrow(HistoryShellError);
    }
    expect(() =>
      assertLiveEvidence({ origin: 'consent-ledger', ref: 'consent-event:syn-001' }, 'consent'),
    ).not.toThrow();
  });
});

/**
 * Imported conversation history as a shell only (WP-044). Contract:
 * docs/contracts/thread-api-v2.md. Full Podium import and number-port waves
 * are WP-115.
 *
 * A shell records source system, external refs, observed timestamps,
 * immutable content refs and import evidence. Partial/unknown completeness
 * carries evidence. Imported state never proves consent, delivery, identity,
 * closure or complete handoff context.
 */

import type { HistoryCompleteness } from './v2-contract.js';

export class HistoryShellError extends Error {
  override readonly name = 'HistoryShellError';
}

const CONTENT_REF = /^sha256:[0-9a-f]{64}$/;

export interface ImportedMessageShell {
  readonly externalMessageRef: string;
  readonly observedAt: string;
  /** Immutable, content-addressed (`sha256:<64 hex>`). */
  readonly contentRef: string;
  readonly direction: 'inbound' | 'outbound' | 'unknown';
  /** Source ordering hint; never trusted over `observedAt`. */
  readonly sourceSeq: number | null;
  /** Raw provider status as imported (e.g. "delivered"); display only. */
  readonly sourceStatus: string | null;
}

export interface HistoryImportBatch {
  readonly tenantId: string;
  readonly sourceSystem: string;
  readonly externalThreadRef: string;
  readonly importBatchRef: string;
  readonly evidenceRef: string;
  readonly importedAt: string;
  readonly completeness: HistoryCompleteness;
  /** Required for partial/unknown. */
  readonly completenessEvidenceRef: string | null;
  readonly messages: readonly ImportedMessageShell[];
}

export interface HistoryGap {
  readonly gapRef: string;
  readonly from: string;
  readonly to: string;
  readonly evidenceRef: string;
  readonly state: 'open' | 'recovered';
  readonly recoveryEvidenceRefs: readonly string[];
}

export interface HistoryImportRecord {
  readonly importBatchRef: string;
  readonly evidenceRef: string;
  readonly importedAt: string;
  readonly declaredCompleteness: HistoryCompleteness;
  readonly fingerprint: string;
}

export interface HistoryShell {
  readonly tenantId: string;
  readonly sourceSystem: string;
  readonly externalThreadRef: string;
  readonly completeness: HistoryCompleteness;
  readonly completenessEvidenceRefs: readonly string[];
  readonly imports: readonly HistoryImportRecord[];
  /** Ordered by observed time; source records are never rewritten. */
  readonly messages: readonly (ImportedMessageShell & { readonly importBatchRef: string })[];
  readonly gaps: readonly HistoryGap[];
}

export type HistoryImportOutcome =
  | { readonly outcome: 'imported'; readonly shell: HistoryShell; readonly added: number }
  | { readonly outcome: 'duplicate'; readonly shell: HistoryShell; readonly added: 0 };

function requireRef(value: string | null | undefined, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HistoryShellError(`${field} is required`);
  }
  return value;
}

function instant(value: string, field: string): number {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new HistoryShellError(`${field} is not a valid instant`);
  return ms;
}

function assertCompleteness(value: HistoryCompleteness, evidenceRef: string | null): void {
  if (value !== 'complete' && value !== 'partial' && value !== 'unknown') {
    throw new HistoryShellError(`completeness ${JSON.stringify(value)} is unknown`);
  }
  if (value !== 'complete' && (evidenceRef === null || evidenceRef.trim() === '')) {
    throw new HistoryShellError(`${value} history must carry completeness evidence`);
  }
}

function messageFingerprint(message: ImportedMessageShell): string {
  return JSON.stringify([
    message.externalMessageRef,
    message.observedAt,
    message.contentRef,
    message.direction,
    message.sourceSeq,
    message.sourceStatus,
  ]);
}

function assertMessage(message: ImportedMessageShell): void {
  requireRef(message.externalMessageRef, 'externalMessageRef');
  instant(message.observedAt, `${message.externalMessageRef} observedAt`);
  if (!CONTENT_REF.test(message.contentRef)) {
    throw new HistoryShellError(
      `${message.externalMessageRef} contentRef must be an immutable sha256 reference`,
    );
  }
  if (!['inbound', 'outbound', 'unknown'].includes(message.direction)) {
    throw new HistoryShellError(`${message.externalMessageRef} direction is unknown`);
  }
  if (message.sourceSeq !== null && !Number.isSafeInteger(message.sourceSeq)) {
    throw new HistoryShellError(`${message.externalMessageRef} sourceSeq must be an integer`);
  }
}

function orderMessages(
  messages: readonly (ImportedMessageShell & { readonly importBatchRef: string })[],
): readonly (ImportedMessageShell & { readonly importBatchRef: string })[] {
  return [...messages].sort(
    (a, b) =>
      Date.parse(a.observedAt) - Date.parse(b.observedAt) ||
      (a.sourceSeq ?? Number.MAX_SAFE_INTEGER) - (b.sourceSeq ?? Number.MAX_SAFE_INTEGER) ||
      (a.externalMessageRef < b.externalMessageRef
        ? -1
        : a.externalMessageRef > b.externalMessageRef
          ? 1
          : 0),
  );
}

function deriveCompleteness(
  declared: HistoryCompleteness,
  gaps: readonly HistoryGap[],
): HistoryCompleteness {
  if (declared === 'unknown') return 'unknown';
  return gaps.some((gap) => gap.state === 'open') ? 'partial' : declared;
}

export function emptyHistoryShell(input: {
  readonly tenantId: string;
  readonly sourceSystem: string;
  readonly externalThreadRef: string;
  readonly evidenceRef: string;
}): HistoryShell {
  requireRef(input.tenantId, 'tenantId');
  requireRef(input.sourceSystem, 'sourceSystem');
  requireRef(input.externalThreadRef, 'externalThreadRef');
  requireRef(input.evidenceRef, 'evidenceRef');
  return {
    tenantId: input.tenantId,
    sourceSystem: input.sourceSystem,
    externalThreadRef: input.externalThreadRef,
    completeness: 'unknown',
    completenessEvidenceRefs: [input.evidenceRef],
    imports: [],
    messages: [],
    gaps: [],
  };
}

/**
 * Apply one import batch. Re-importing the same batch is a no-op; a message
 * already held under the same external ref must be byte-identical (content is
 * immutable). Out-of-order source messages are ordered by observed time.
 */
export function importHistoryBatch(
  shell: HistoryShell,
  batch: HistoryImportBatch,
): HistoryImportOutcome {
  if (
    batch.tenantId !== shell.tenantId ||
    batch.sourceSystem !== shell.sourceSystem ||
    batch.externalThreadRef !== shell.externalThreadRef
  ) {
    throw new HistoryShellError('import batch does not belong to this history shell');
  }
  requireRef(batch.importBatchRef, 'importBatchRef');
  requireRef(batch.evidenceRef, 'evidenceRef');
  instant(batch.importedAt, 'importedAt');
  assertCompleteness(batch.completeness, batch.completenessEvidenceRef);
  batch.messages.forEach(assertMessage);
  const fingerprint = JSON.stringify([
    batch.completeness,
    batch.completenessEvidenceRef,
    batch.messages.map(messageFingerprint).sort(),
  ]);
  const prior = shell.imports.find((record) => record.importBatchRef === batch.importBatchRef);
  if (prior !== undefined) {
    if (prior.fingerprint !== fingerprint) {
      throw new HistoryShellError(
        `import batch ${batch.importBatchRef} was already applied with different content`,
      );
    }
    return { outcome: 'duplicate', shell, added: 0 };
  }
  const held = new Map(shell.messages.map((m) => [m.externalMessageRef, m]));
  const additions: (ImportedMessageShell & { readonly importBatchRef: string })[] = [];
  for (const message of batch.messages) {
    const existing = held.get(message.externalMessageRef);
    if (existing !== undefined) {
      if (messageFingerprint(existing) !== messageFingerprint(message)) {
        throw new HistoryShellError(
          `message ${message.externalMessageRef} conflicts with its immutable imported record`,
        );
      }
      continue;
    }
    const added = Object.freeze({ ...message, importBatchRef: batch.importBatchRef });
    held.set(message.externalMessageRef, added);
    additions.push(added);
  }
  const evidence = [
    ...shell.completenessEvidenceRefs,
    batch.evidenceRef,
    ...(batch.completenessEvidenceRef !== null ? [batch.completenessEvidenceRef] : []),
  ];
  return {
    outcome: 'imported',
    added: additions.length,
    shell: {
      ...shell,
      completeness: deriveCompleteness(batch.completeness, shell.gaps),
      completenessEvidenceRefs: [...new Set(evidence)],
      imports: [
        ...shell.imports,
        {
          importBatchRef: batch.importBatchRef,
          evidenceRef: batch.evidenceRef,
          importedAt: batch.importedAt,
          declaredCompleteness: batch.completeness,
          fingerprint,
        },
      ],
      messages: orderMessages([...shell.messages, ...additions]),
    },
  };
}

/** Record a known hole in the source history; the shell becomes partial. */
export function recordHistoryGap(
  shell: HistoryShell,
  gap: {
    readonly gapRef: string;
    readonly from: string;
    readonly to: string;
    readonly evidenceRef: string;
  },
): HistoryShell {
  requireRef(gap.gapRef, 'gapRef');
  requireRef(gap.evidenceRef, 'gap evidenceRef');
  if (instant(gap.from, 'gap from') > instant(gap.to, 'gap to')) {
    throw new HistoryShellError('gap window must be ordered');
  }
  if (shell.gaps.some((existing) => existing.gapRef === gap.gapRef)) {
    throw new HistoryShellError(`gap ${gap.gapRef} is already recorded`);
  }
  const gaps = [...shell.gaps, { ...gap, state: 'open' as const, recoveryEvidenceRefs: [] }];
  return {
    ...shell,
    gaps,
    completeness: shell.completeness === 'unknown' ? 'unknown' : 'partial',
    completenessEvidenceRefs: [...new Set([...shell.completenessEvidenceRefs, gap.evidenceRef])],
  };
}

/**
 * Gap recovery imports the recovered batch and APPENDS its evidence to the
 * gap; nothing already held is rewritten. Messages outside the gap window
 * cannot be smuggled in under a recovery.
 */
export function recoverHistoryGap(
  shell: HistoryShell,
  gapRef: string,
  batch: HistoryImportBatch,
): HistoryImportOutcome {
  const gap = shell.gaps.find((candidate) => candidate.gapRef === gapRef);
  if (gap === undefined) throw new HistoryShellError(`gap ${gapRef} is not recorded`);
  const from = instant(gap.from, 'gap from');
  const to = instant(gap.to, 'gap to');
  for (const message of batch.messages) {
    const observed = instant(message.observedAt, 'observedAt');
    if (observed < from || observed > to) {
      throw new HistoryShellError(
        `recovered message ${message.externalMessageRef} lies outside gap ${gapRef}`,
      );
    }
  }
  const result = importHistoryBatch(shell, batch);
  const gaps = result.shell.gaps.map((candidate) =>
    candidate.gapRef === gapRef
      ? {
          ...candidate,
          state: 'recovered' as const,
          recoveryEvidenceRefs: [
            ...new Set([...candidate.recoveryEvidenceRefs, batch.evidenceRef]),
          ],
        }
      : candidate,
  );
  const latest = result.shell.imports.at(-1)?.declaredCompleteness ?? 'unknown';
  return {
    ...result,
    shell: {
      ...result.shell,
      gaps,
      completeness: deriveCompleteness(latest, gaps),
    },
  } as HistoryImportOutcome;
}

export const importedHistoryClaims = [
  'consent',
  'delivery',
  'identity',
  'closure',
  'complete-handoff-context',
] as const;
export type ImportedHistoryClaim = (typeof importedHistoryClaims)[number];

export interface ImportedHistoryProof {
  readonly claim: ImportedHistoryClaim;
  readonly proven: false;
  readonly completeness: HistoryCompleteness;
  readonly reason: 'imported-history-is-not-live-evidence';
}

/** Imported state never proves anything live — even a `complete` shell. */
export function importedHistoryProves(
  shell: HistoryShell,
  claim: ImportedHistoryClaim,
): ImportedHistoryProof {
  if (!(importedHistoryClaims as readonly string[]).includes(claim)) {
    throw new HistoryShellError(`unknown claim ${JSON.stringify(claim)}`);
  }
  return {
    claim,
    proven: false,
    completeness: shell.completeness,
    reason: 'imported-history-is-not-live-evidence',
  };
}

export type EvidenceOrigin =
  | 'imported-history'
  | 'consent-ledger'
  | 'provider-receipt'
  | 'identity-verification'
  | 'workitem-event';

/** Guard for consumers: refuses imported history offered as live evidence. */
export function assertLiveEvidence(
  evidence: { readonly origin: EvidenceOrigin; readonly ref: string },
  claim: ImportedHistoryClaim,
): void {
  requireRef(evidence.ref, 'evidence ref');
  if (evidence.origin === 'imported-history') {
    throw new HistoryShellError(`imported history cannot prove ${claim}`);
  }
}

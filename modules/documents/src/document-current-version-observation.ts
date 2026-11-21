/**
 * Records the version number the real document head selector returns.
 * The result is not an appended version.
 */

import {
  currentVersion,
  documentVersionKinds,
  type DocumentVersion,
  type DocumentVersionKind,
} from './records.js';

export interface DocumentCurrentVersionObserved {
  readonly status: 'observed';
  readonly versionNo: number | null;
}

export interface DocumentCurrentVersionRefused {
  readonly status: 'refused';
  readonly code: 'invalid-version';
}

export type DocumentCurrentVersionObservation =
  | DocumentCurrentVersionObserved
  | DocumentCurrentVersionRefused;

function refused(): DocumentCurrentVersionRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-version' });
}

function isKind(value: unknown): value is DocumentVersionKind {
  return typeof value === 'string' && (documentVersionKinds as readonly string[]).includes(value);
}

function validRow(version: DocumentVersion): boolean {
  const kind: unknown = version.kind;
  const versionNo: unknown = version.versionNo;
  const superseded: unknown = version.superseded;
  return isKind(kind) && Number.isInteger(versionNo) && typeof superseded === 'boolean';
}

export function observeDocumentCurrentVersion(
  versions: readonly DocumentVersion[],
): DocumentCurrentVersionObservation {
  try {
    for (const version of versions) {
      if (!validRow(version)) return refused();
    }
    const head = currentVersion(versions);
    return Object.freeze({
      status: 'observed',
      versionNo: head === null ? null : head.versionNo,
    });
  } catch {
    return refused();
  }
}

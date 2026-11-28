/**
 * Records which synthetic version the shared effective-date selector returns.
 * The result is not a policy.
 */

import { isEffectiveDate, selectEffectiveVersion } from './effective-dating.js';
import type { EffectiveDatedVersion } from './effective-dating.js';

export interface EffectiveVersionObserved {
  readonly status: 'observed';
  readonly version: number | null;
}

export interface EffectiveVersionRefused {
  readonly status: 'refused';
  readonly code: 'invalid-version';
}

export type EffectiveVersionObservation = EffectiveVersionObserved | EffectiveVersionRefused;

function refused(): EffectiveVersionRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-version' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseVersions(value: unknown): readonly EffectiveDatedVersion[] | null {
  if (!Array.isArray(value)) return null;
  const rows: EffectiveDatedVersion[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const version = item['version'];
    const effectiveOn = item['effectiveOn'];
    if (typeof version !== 'number' || !Number.isSafeInteger(version)) return null;
    if (typeof effectiveOn !== 'string' || !isEffectiveDate(effectiveOn)) return null;
    rows.push({ version, effectiveOn });
  }
  return rows;
}

/** Refuse a bad calendar string before selectEffectiveVersion. The caller supplies asOf. */
export function observeEffectiveVersion(input: unknown): EffectiveVersionObservation {
  if (!isRecord(input)) return refused();
  const asOf = input['asOf'];
  if (typeof asOf !== 'string' || !isEffectiveDate(asOf)) return refused();
  const versions = parseVersions(input['versions']);
  if (versions === null) return refused();
  const selected = selectEffectiveVersion(versions, asOf);
  return Object.freeze({
    status: 'observed',
    version: selected === undefined ? null : selected.version,
  });
}

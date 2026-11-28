/**
 * Records whether one config entry passes the real write check. The result
 * is not a stored config row.
 */

import * as config from './config-registry.js';
import { TenancyInvariantError } from './tenancy.js';

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface ConfigEntryWritableObservedV1 {
  readonly status: 'observed';
  readonly writable: true;
}

export interface ConfigEntryWritableRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-config-entry';
}

export type ConfigEntryWritableObservationV1 =
  ConfigEntryWritableObservedV1 | ConfigEntryWritableRefusedV1;

export interface ConfigEntryWritableRequestV1 {
  readonly entry: unknown;
}

function refused(): ConfigEntryWritableRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-config-entry' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isInstant(value: string): boolean {
  if (!INSTANT.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return (
    lastDay !== undefined &&
    day >= 1 &&
    day <= lastDay &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59
  );
}

export function observeConfigEntryWritable(
  input: ConfigEntryWritableRequestV1,
): ConfigEntryWritableObservationV1 {
  let entry: config.ConfigEntry;
  try {
    const candidate = input.entry;
    if (!isRecord(candidate) || !isPlainObject(candidate.value)) {
      return refused();
    }
    if (
      candidate.changedAt !== undefined &&
      (typeof candidate.changedAt !== 'string' || !isInstant(candidate.changedAt))
    ) {
      return refused();
    }
    entry = candidate as unknown as config.ConfigEntry;
  } catch {
    return refused();
  }
  try {
    config.assertConfigEntryWritable(entry);
    return Object.freeze({ status: 'observed', writable: true });
  } catch (error) {
    if (error instanceof config.ConfigRegistryError || error instanceof TenancyInvariantError) {
      return refused();
    }
    throw error;
  }
}

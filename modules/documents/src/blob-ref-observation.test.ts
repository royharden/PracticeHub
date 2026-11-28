import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blobBucket, blobRefFor } from './blob.js';
import * as blobs from './blob.js';
import { observeBlobRef } from './blob-ref-observation.js';

const zeros = '0000000000000000000000000000000000000000000000000000000000000000';
const known = 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb';

describe('blob ref observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls blobRefFor and records the producer ref', () => {
    const source = readFileSync(new URL('./blob-ref-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('blobRefFor');
    expect(source).not.toContain('blob://');
    expect(source).not.toContain('hashContent');
    expect(source).not.toContain('contentByteLength');
    expect(source).not.toContain('hashFromRef');
    expect(source).not.toContain('isBlobRef');
    expect(source).not.toContain('InMemoryBlobStore');
    expect(source).not.toContain('bucket');
    expect(observeBlobRef.length).toBe(1);

    const before = zeros;
    const zerosExpected = blobRefFor(zeros);
    const knownExpected = blobRefFor(known);
    const producer = vi.spyOn(blobs, 'blobRefFor');
    const content = vi.spyOn(blobs, 'hashContent');
    const bytes = vi.spyOn(blobs, 'contentByteLength');
    const fromRef = vi.spyOn(blobs, 'hashFromRef');
    const check = vi.spyOn(blobs, 'isBlobRef');

    const zeroResult = observeBlobRef(zeros);
    const knownResult = observeBlobRef(known);

    expect(zerosExpected).toBe(`blob://${blobBucket}/${zeros}`);
    expect(knownExpected).toBe(`blob://${blobBucket}/${known}`);
    expect(blobBucket).toBe('documents');
    expect(zeroResult).toEqual({
      status: 'observed',
      ref: 'blob://documents/0000000000000000000000000000000000000000000000000000000000000000',
    });
    expect(knownResult).toEqual({ status: 'observed', ref: `blob://documents/${known}` });
    if (zeroResult.status !== 'observed') throw new Error('expected observed ref');
    expect(Object.isFrozen(zeroResult)).toBe(true);
    expect(zeroResult).not.toHaveProperty('bytes');
    expect(zeroResult).not.toHaveProperty('contentHash');
    expect(zeros).toBe(before);
    expect(producer).toHaveBeenCalledTimes(2);
    expect(content).not.toHaveBeenCalled();
    expect(bytes).not.toHaveBeenCalled();
    expect(fromRef).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it('refuses a bad hash from the helper and returns no exception text', () => {
    const producer = vi.spyOn(blobs, 'blobRefFor');
    const bad = [known.toUpperCase(), zeros.slice(0, 63), '', `blob://documents/${zeros}`];
    for (const hash of bad) {
      const before = hash;
      const result = observeBlobRef(hash);
      expect(result).toEqual({ status: 'refused', code: 'invalid-blob-ref' });
      expect(result).not.toHaveProperty('message');
      expect(result).not.toHaveProperty('ref');
      expect(result).not.toHaveProperty('bytes');
      expect(Object.isFrozen(result)).toBe(true);
      expect(hash).toBe(before);
    }
    expect(producer).toHaveBeenCalledTimes(4);
  });

  it('refuses a non-string hash before the helper', () => {
    const producer = vi.spyOn(blobs, 'blobRefFor');
    const content = vi.spyOn(blobs, 'hashContent');
    const cases: unknown[] = [
      null,
      undefined,
      0,
      { hash: zeros },
      { hash: zeros, bucket: 'other' },
    ];
    for (const hash of cases) {
      const before = typeof hash === 'object' && hash !== null ? structuredClone(hash) : hash;
      const result = observeBlobRef(hash);
      expect(result).toEqual({ status: 'refused', code: 'invalid-blob-ref' });
      expect(result).not.toHaveProperty('ref');
      expect(Object.isFrozen(result)).toBe(true);
      expect(hash).toEqual(before);
    }
    expect(producer).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
  });
});

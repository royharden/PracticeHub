import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isBlobRef } from './blob.js';
import * as blobs from './blob.js';
import { observeBlobRefPredicate } from './blob-ref-predicate-observation.js';

const zeros = '0000000000000000000000000000000000000000000000000000000000000000';
const known = 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb';

describe('blob ref predicate observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls isBlobRef and records a documents-bucket match', () => {
    const source = readFileSync(
      new URL('./blob-ref-predicate-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('isBlobRef');
    expect(source).not.toContain('refPattern');
    expect(source).not.toContain('[0-9a-f]{64}');
    expect(source).not.toContain('blob:\\/\\/');
    expect(source).not.toContain('blob://');
    expect(source).not.toContain('blobRefFor');
    expect(source).not.toContain('hashFromRef');
    expect(source).not.toContain('hashContent');
    expect(source).not.toContain('contentByteLength');
    expect(source).not.toContain('verifyBlobIntegrity');
    expect(source).not.toContain('InMemoryBlobStore');
    expect(observeBlobRefPredicate.length).toBe(1);

    const ref = `blob://documents/${zeros}`;
    const expected = isBlobRef(ref);
    const producer = vi.spyOn(blobs, 'isBlobRef');
    const built = vi.spyOn(blobs, 'blobRefFor');
    const fromRef = vi.spyOn(blobs, 'hashFromRef');
    const content = vi.spyOn(blobs, 'hashContent');
    const bytes = vi.spyOn(blobs, 'contentByteLength');
    const integrity = vi.spyOn(blobs, 'verifyBlobIntegrity');
    const before = ref;
    const result = observeBlobRefPredicate(ref);

    expect(expected).toBe(true);
    expect(result).toEqual({ status: 'observed', isBlobRef: true });
    expect(result).not.toHaveProperty('bytes');
    expect(result).not.toHaveProperty('code');
    if (result.status !== 'observed') throw new Error('expected observed predicate');
    expect(Object.isFrozen(result)).toBe(true);
    expect(ref).toBe(before);
    expect(producer).toHaveBeenCalledTimes(1);
    expect(built).not.toHaveBeenCalled();
    expect(fromRef).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
    expect(bytes).not.toHaveBeenCalled();
    expect(integrity).not.toHaveBeenCalled();
  });

  it('accepts any grammar-valid bucket', () => {
    const ref = `blob://other/${known}`;
    const expected = isBlobRef(ref);
    const producer = vi.spyOn(blobs, 'isBlobRef');
    const content = vi.spyOn(blobs, 'hashContent');
    const before = ref;
    const result = observeBlobRefPredicate(ref);

    expect(expected).toBe(true);
    expect(result).toEqual({ status: 'observed', isBlobRef: true });
    expect(Object.isFrozen(result)).toBe(true);
    expect(result).not.toHaveProperty('bytes');
    expect(ref).toBe(before);
    expect(producer).toHaveBeenCalledTimes(1);
    expect(content).not.toHaveBeenCalled();
  });

  it('records a grammar miss as observed false and does not throw', () => {
    const misses = [known.toUpperCase(), zeros.slice(0, 63), '', zeros, 'blob://documents/'];
    expect(misses[1]).toHaveLength(63);
    const expected = misses.map((ref) => isBlobRef(ref));
    const producer = vi.spyOn(blobs, 'isBlobRef');
    for (const ref of misses) {
      const before = ref;
      const result = observeBlobRefPredicate(ref);
      expect(result).toEqual({ status: 'observed', isBlobRef: false });
      expect(result).not.toHaveProperty('code');
      expect(result).not.toHaveProperty('message');
      expect(result).not.toHaveProperty('bytes');
      expect(Object.isFrozen(result)).toBe(true);
      expect(ref).toBe(before);
    }
    expect(expected).toEqual([false, false, false, false, false]);
    expect(producer).toHaveBeenCalledTimes(5);
  });

  it('refuses a non-string before the predicate', () => {
    const producer = vi.spyOn(blobs, 'isBlobRef');
    const content = vi.spyOn(blobs, 'hashContent');
    const cases: unknown[] = [null, undefined, 0, false, { ref: `blob://documents/${zeros}` }];
    for (const value of cases) {
      const before = typeof value === 'object' && value !== null ? structuredClone(value) : value;
      const result = observeBlobRefPredicate(value);
      expect(result).toEqual({ status: 'refused', code: 'invalid-blob-ref' });
      expect(result).not.toHaveProperty('isBlobRef');
      expect(result).not.toHaveProperty('bytes');
      expect(Object.isFrozen(result)).toBe(true);
      expect(value).toEqual(before);
    }
    expect(producer).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
  });
});

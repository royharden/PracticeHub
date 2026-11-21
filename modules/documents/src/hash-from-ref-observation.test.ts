import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashFromRef } from './blob.js';
import * as blobs from './blob.js';
import { observeHashFromRef } from './hash-from-ref-observation.js';

const zeros = '0000000000000000000000000000000000000000000000000000000000000000';
const known = 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb';

describe('hash from ref observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls hashFromRef and records the documents-bucket hash', () => {
    const source = readFileSync(new URL('./hash-from-ref-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('hashFromRef');
    expect(source).not.toContain('refPattern');
    expect(source).not.toContain('[0-9a-f]{64}');
    expect(source).not.toContain('blob:\\/\\/');
    expect(source).not.toContain('blobRefFor');
    expect(source).not.toContain('hashContent');
    expect(source).not.toContain('contentByteLength');
    expect(source).not.toContain('isBlobRef');
    expect(source).not.toContain('InMemoryBlobStore');
    expect(observeHashFromRef.length).toBe(1);

    const documentsZeros = `blob://documents/${zeros}`;
    const documentsKnown = `blob://documents/${known}`;
    const zerosExpected = hashFromRef(documentsZeros);
    const knownExpected = hashFromRef(documentsKnown);
    const producer = vi.spyOn(blobs, 'hashFromRef');
    const built = vi.spyOn(blobs, 'blobRefFor');
    const content = vi.spyOn(blobs, 'hashContent');
    const bytes = vi.spyOn(blobs, 'contentByteLength');
    const check = vi.spyOn(blobs, 'isBlobRef');

    const zeroBefore = documentsZeros;
    const knownBefore = documentsKnown;
    const zeroResult = observeHashFromRef(documentsZeros);
    const knownResult = observeHashFromRef(documentsKnown);

    expect(zerosExpected).toBe(zeros);
    expect(knownExpected).toBe(known);
    expect(zeroResult).toEqual({ status: 'observed', hash: zeros });
    expect(knownResult).toEqual({ status: 'observed', hash: known });
    if (zeroResult.status !== 'observed') throw new Error('expected observed hash');
    expect(Object.isFrozen(zeroResult)).toBe(true);
    expect(zeroResult).not.toHaveProperty('bytes');
    expect(zeroResult).not.toHaveProperty('ref');
    expect(documentsZeros).toBe(zeroBefore);
    expect(documentsKnown).toBe(knownBefore);
    expect(producer).toHaveBeenCalledTimes(2);
    expect(built).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
    expect(bytes).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it('reads the same hash from any grammar-valid bucket', () => {
    const other = `blob://other/${zeros}`;
    const expected = hashFromRef(other);
    const producer = vi.spyOn(blobs, 'hashFromRef');
    const content = vi.spyOn(blobs, 'hashContent');
    const before = other;
    const result = observeHashFromRef(other);

    expect(expected).toBe(zeros);
    expect(result).toEqual({
      status: 'observed',
      hash: '0000000000000000000000000000000000000000000000000000000000000000',
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(result).not.toHaveProperty('bytes');
    expect(other).toBe(before);
    expect(producer).toHaveBeenCalledTimes(1);
    expect(content).not.toHaveBeenCalled();
  });

  it('refuses a bad ref from the helper and returns no exception text', () => {
    const producer = vi.spyOn(blobs, 'hashFromRef');
    const bad = [known.toUpperCase(), zeros.slice(0, 63), '', zeros, 'blob://documents/'];
    expect(bad[1]).toHaveLength(63);
    for (const ref of bad) {
      const before = ref;
      const result = observeHashFromRef(ref);
      expect(result).toEqual({ status: 'refused', code: 'invalid-blob-hash' });
      expect(result).not.toHaveProperty('message');
      expect(result).not.toHaveProperty('hash');
      expect(result).not.toHaveProperty('bytes');
      expect(Object.isFrozen(result)).toBe(true);
      expect(ref).toBe(before);
    }
    expect(producer).toHaveBeenCalledTimes(5);
  });

  it('refuses a non-string ref before the helper', () => {
    const producer = vi.spyOn(blobs, 'hashFromRef');
    const content = vi.spyOn(blobs, 'hashContent');
    const built = vi.spyOn(blobs, 'blobRefFor');
    const cases: unknown[] = [null, undefined, 0, false, { ref: `blob://documents/${zeros}` }];
    for (const ref of cases) {
      const before = typeof ref === 'object' && ref !== null ? structuredClone(ref) : ref;
      const result = observeHashFromRef(ref);
      expect(result).toEqual({ status: 'refused', code: 'invalid-blob-hash' });
      expect(result).not.toHaveProperty('hash');
      expect(Object.isFrozen(result)).toBe(true);
      expect(ref).toEqual(before);
    }
    expect(producer).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
    expect(built).not.toHaveBeenCalled();
  });
});

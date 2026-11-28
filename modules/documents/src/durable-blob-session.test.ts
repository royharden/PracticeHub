/** WP-024 unit proofs. Recording storage is NOT real MinIO/DB durability. */
import { describe, expect, it } from 'vitest';
import {
  BlobIntegrityError,
  BlobStoreError,
  InMemoryBlobStore,
  blobRefFor,
  hashContent,
} from './blob.js';
import type { BlobObject, BlobPutInput, BlobStat } from './blob.js';
import { openDurableBlobSession } from './durable-blob-session.js';
import type { DurableBlobStorage } from './durable-blob-session.js';

const input = { bytes: '\ufeffsynthetic-é-🧪', mediaType: 'text/plain', synthetic: true } as const;

class RecordingStorage implements DurableBlobStorage {
  public readonly objects = new InMemoryBlobStore();
  public readonly events: string[] = [];
  public failAtWrite = 0;
  public writes = 0;
  public async write(value: BlobPutInput): Promise<BlobStat> {
    this.writes++;
    this.events.push('write');
    if (this.writes === this.failAtWrite) throw new Error('synthetic storage refusal');
    return this.objects.put(value);
  }
  public async read(ref: string): Promise<BlobObject> {
    this.events.push('read');
    return this.objects.get(ref);
  }
}

describe('operation-scoped durable blob lifecycle', () => {
  it('hydrates authoritative metadata, then allows synchronous verified reads without writes', async () => {
    const storage = new RecordingStorage();
    const anchor = storage.objects.put(input);
    const session = await openDurableBlobSession(storage, [anchor, anchor]);
    expect(session.store.get(anchor.ref)).toEqual({ ...anchor, bytes: input.bytes });
    expect(session.store.has(anchor.ref)).toBe(true);
    expect(storage.events).toEqual(['read']);
    await session.persist();
    expect(storage.writes).toBe(0);
    expect(() => session.store.put(input)).toThrow('sealed');
  });

  it('does not report unhydrated references as present or read them implicitly', async () => {
    const storage = new RecordingStorage();
    const anchor = storage.objects.put(input);
    const session = await openDurableBlobSession(storage, []);
    expect(session.store.has(anchor.ref)).toBe(false);
    expect(() => session.store.get(anchor.ref)).toThrow('not hydrated');
    expect(storage.events).toEqual([]);
  });

  it('deduplicates staged bytes and awaits write plus independent read-back before commit', async () => {
    const storage = new RecordingStorage();
    const session = await openDurableBlobSession(storage, []);
    const first = session.store.put(input);
    expect(session.store.put(input)).toEqual(first);
    expect(storage.writes).toBe(0);
    expect(session.store.get(first.ref).bytes).toBe(input.bytes);
    await session.persist();
    storage.events.push('db-commit');
    expect(storage.events).toEqual(['write', 'read', 'db-commit']);
    await session.persist();
    expect(storage.writes).toBe(1);
    const reopened = await openDurableBlobSession(storage, [first]);
    expect(reopened.store.get(first.ref).bytes).toBe(input.bytes);
  });

  it('preserves a completed write as an orphan on later failure; fresh-session retry works', async () => {
    const storage = new RecordingStorage();
    storage.failAtWrite = 2;
    const session = await openDurableBlobSession(storage, []);
    const first = session.store.put(input);
    const other = { ...input, bytes: 'synthetic second object' };
    const second = session.store.put(other);
    let committed = false;
    await expect(
      (async () => {
        await session.persist();
        committed = true;
      })(),
    ).rejects.toThrow('must not proceed');
    expect(committed).toBe(false);
    expect(storage.objects.has(first.ref)).toBe(true);
    expect(storage.objects.has(second.ref)).toBe(false);
    expect(() => session.store.put(input)).toThrow('sealed');
    expect(() => session.store.get(first.ref)).toThrow('unavailable');
    await expect(session.persist()).rejects.toThrow('cannot persist again');
    storage.failAtWrite = 0;
    const retry = await openDurableBlobSession(storage, [first]);
    retry.store.put(other);
    await retry.persist();
    expect(storage.objects.get(second.ref).bytes).toBe(other.bytes);
  });

  it('rejects missing objects and corruption during hydration', async () => {
    const storage = new RecordingStorage();
    const anchor = storage.objects.put(input);
    storage.objects.corruptForTest(anchor.ref, 'synthetic tamper');
    await expect(openDurableBlobSession(storage, [anchor])).rejects.toThrow(BlobIntegrityError);
    const missing = new RecordingStorage();
    await expect(openDurableBlobSession(missing, [anchor])).rejects.toThrow(BlobStoreError);
  });

  it.each(['contentHash', 'contentBytes', 'mediaType', 'ref'] as const)(
    'refuses a mismatched authoritative %s anchor',
    async (field) => {
      const storage = new RecordingStorage();
      const anchor = storage.objects.put(input);
      const mismatch = {
        ...anchor,
        ...(field === 'contentHash' ? { contentHash: hashContent('other') } : {}),
        ...(field === 'contentBytes' ? { contentBytes: anchor.contentBytes + 1 } : {}),
        ...(field === 'mediaType' ? { mediaType: 'application/pdf' } : {}),
        ...(field === 'ref' ? { ref: anchor.ref.replace('documents', 'foreign') } : {}),
      };
      await expect(openDurableBlobSession(storage, [mismatch])).rejects.toThrow(BlobIntegrityError);
    },
  );

  it('rejects conflicting same-address metadata and non-synthetic inputs', async () => {
    const storage = new RecordingStorage();
    const anchor = storage.objects.put(input);
    await expect(
      openDurableBlobSession(storage, [anchor, { ...anchor, mediaType: 'application/pdf' }]),
    ).rejects.toThrow('conflicting');
    const session = await openDurableBlobSession(storage, []);
    expect(() => session.store.put({ ...input, synthetic: false as unknown as true })).toThrow(
      'synthetic',
    );
    session.store.put(input);
    expect(() => session.store.put({ ...input, mediaType: 'application/pdf' })).toThrow(
      'conflicting',
    );
    expect(() => session.store.get('blob://foreign/' + hashContent(input.bytes))).toThrow('bucket');
    expect(() => session.store.has('bad-ref')).toThrow(BlobStoreError);
  });

  it('fails closed when write acknowledgements or read-back lie', async () => {
    const object = new InMemoryBlobStore();
    const anchor = object.put(input);
    for (const lie of ['ack', 'read'] as const) {
      const storage: DurableBlobStorage = {
        async write() {
          return { ...anchor, contentBytes: lie === 'ack' ? 0 : anchor.contentBytes };
        },
        async read() {
          return { ...object.get(anchor.ref), bytes: 'synthetic corruption' };
        },
      };
      const session = await openDurableBlobSession(storage, []);
      session.store.put(input);
      await expect(session.persist()).rejects.toThrow('must not proceed');
    }
  });

  it('seals during an in-flight write and refuses concurrent persistence', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const objects = new InMemoryBlobStore();
    const storage: DurableBlobStorage = {
      async write(value) {
        await gate;
        return objects.put(value);
      },
      async read(ref) {
        return objects.get(ref);
      },
    };
    const session = await openDurableBlobSession(storage, []);
    const anchor = session.store.put(input);
    const persisting = session.persist();
    expect(() => session.store.put(input)).toThrow('sealed');
    expect(() => session.store.get(anchor.ref)).toThrow('unavailable');
    await expect(session.persist()).rejects.toThrow('cannot persist again');
    if (release === undefined) throw new Error('gate was not initialized');
    release();
    await persisting;
    expect(session.store.get(anchor.ref).bytes).toBe(input.bytes);
  });

  it('defends against caller mutation of returned objects and hydration metadata', async () => {
    const storage = new RecordingStorage();
    const session = await openDurableBlobSession(storage, []);
    const anchor = session.store.put(input);
    const returned = session.store.get(anchor.ref);
    Object.assign(returned, { bytes: 'tamper' });
    Object.assign(anchor, { contentHash: hashContent('tamper') });
    expect(session.store.get(blobRefFor(hashContent(input.bytes))).bytes).toBe(input.bytes);
    await session.persist();
  });
});

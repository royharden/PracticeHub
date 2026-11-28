/** WP-024: an operation-local bridge to the frozen synchronous BlobStore.
 * Hydrate trusted metadata before domain reads; await persist BEFORE DB commit.
 * Object writes are not a DB transaction. Failed operations can leave orphans;
 * retry with a fresh session. This module never deletes stored objects.
 */
import {
  BlobIntegrityError,
  BlobStoreError,
  blobRefFor,
  contentByteLength,
  hashContent,
  hashFromRef,
} from './blob.js';
import type { BlobObject, BlobPutInput, BlobStat, BlobStore } from './blob.js';

/** Implementations must be bound to the authenticated tenant by the host. */
export interface DurableBlobStorage {
  read(ref: string): Promise<BlobObject>;
  write(input: BlobPutInput): Promise<BlobStat>;
}

export interface DurableBlobSession {
  readonly store: BlobStore;
  /** Seals this session. A rejection MUST abort the enclosing DB transaction. */
  persist(): Promise<void>;
}

function validateAnchor(stat: BlobStat): void {
  if (
    stat.ref !== blobRefFor(hashFromRef(stat.ref)) ||
    stat.contentHash !== hashFromRef(stat.ref) ||
    !Number.isSafeInteger(stat.contentBytes) ||
    stat.contentBytes < 0 ||
    typeof stat.mediaType !== 'string' ||
    stat.mediaType.trim().length === 0 ||
    /[\r\n\0]/.test(stat.mediaType)
  ) {
    throw new BlobIntegrityError('invalid document blob integrity anchor');
  }
}

function sameAnchor(actual: BlobStat, expected: BlobStat): boolean {
  return (
    actual.ref === expected.ref &&
    actual.contentHash === expected.contentHash &&
    actual.contentBytes === expected.contentBytes &&
    actual.mediaType === expected.mediaType
  );
}

function verifiedObject(object: BlobObject, expected: BlobStat): BlobObject {
  validateAnchor(expected);
  if (
    typeof object.bytes !== 'string' ||
    !sameAnchor(object, expected) ||
    hashContent(object.bytes) !== expected.contentHash ||
    contentByteLength(object.bytes) !== expected.contentBytes
  ) {
    throw new BlobIntegrityError('document blob does not match its recorded integrity anchor');
  }
  // Never retain a mutable object supplied by a storage implementation.
  return { ...expected, bytes: object.bytes };
}

/** known MUST come from authorized tenant metadata, never a browser request.
 * Only the returned working set is synchronous; it is not itself durable.
 */
export async function openDurableBlobSession(
  storage: DurableBlobStorage,
  known: readonly BlobStat[],
): Promise<DurableBlobSession> {
  const anchors = known.map((stat) => ({ ...stat }));
  const objects = new Map<string, BlobObject>();
  const pending = new Map<string, BlobObject>();
  let phase: 'open' | 'persisting' | 'persisted' | 'failed' = 'open';

  for (const anchor of anchors) {
    validateAnchor(anchor);
    const previous = objects.get(anchor.ref);
    if (previous !== undefined) {
      if (!sameAnchor(previous, anchor)) {
        throw new BlobIntegrityError('conflicting document blob integrity anchors');
      }
      continue;
    }
    objects.set(anchor.ref, verifiedObject(await storage.read(anchor.ref), anchor));
  }

  function readable(): void {
    if (phase === 'failed' || phase === 'persisting') {
      throw new BlobStoreError('blob session is unavailable during or after a failed persist');
    }
  }

  const store: BlobStore = {
    put(input) {
      if (phase !== 'open') throw new BlobStoreError('blob session is sealed');
      if (input.synthetic !== true || typeof input.bytes !== 'string') {
        throw new BlobStoreError('blob session accepts synthetic UTF-8 content only');
      }
      const contentHash = hashContent(input.bytes);
      const stat: BlobStat = {
        ref: blobRefFor(contentHash),
        contentHash,
        contentBytes: contentByteLength(input.bytes),
        mediaType: input.mediaType,
      };
      validateAnchor(stat);
      const previous = objects.get(stat.ref);
      if (previous !== undefined && !sameAnchor(previous, stat)) {
        throw new BlobIntegrityError('same content address has conflicting document metadata');
      }
      if (previous === undefined) {
        const object = { ...stat, bytes: input.bytes };
        objects.set(stat.ref, object);
        pending.set(stat.ref, object);
      }
      return { ...stat };
    },
    get(ref) {
      readable();
      if (ref !== blobRefFor(hashFromRef(ref))) throw new BlobStoreError('unsupported blob bucket');
      const object = objects.get(ref);
      if (object === undefined) throw new BlobStoreError('blob is not hydrated in this operation');
      return verifiedObject(object, object);
    },
    has(ref) {
      readable();
      if (ref !== blobRefFor(hashFromRef(ref))) throw new BlobStoreError('unsupported blob bucket');
      return objects.has(ref);
    },
  };

  return {
    store,
    async persist() {
      if (phase === 'persisted') return;
      if (phase !== 'open') throw new BlobStoreError('blob session cannot persist again');
      phase = 'persisting';
      try {
        for (const object of pending.values()) {
          const written = await storage.write({
            bytes: object.bytes,
            mediaType: object.mediaType,
            synthetic: true,
          });
          if (!sameAnchor(written, object)) {
            throw new BlobIntegrityError('persisted blob acknowledgement does not match');
          }
          verifiedObject(await storage.read(object.ref), object);
        }
        phase = 'persisted';
      } catch {
        phase = 'failed';
        // Storage exceptions can carry request/credential details; do not expose them.
        throw new BlobStoreError('blob persistence failed; database commit must not proceed');
      }
    },
  };
}

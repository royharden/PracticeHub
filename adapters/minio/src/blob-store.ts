/** WP-024 MinIO implementation. SDK types stay inside this adapter.
 * Host uses the native-options factory and an authenticated tenant binding.
 * No bucket provisioning, credential discovery, listing or deletion occurs here.
 */
import { Client } from 'minio';

import {
  BlobIntegrityError,
  BlobStoreError,
  blobBucket,
  blobRefFor,
  contentByteLength,
  hashContent,
  hashFromRef,
} from '../../../modules/documents/src/blob.js';
import type { BlobObject, BlobPutInput, BlobStat } from '../../../modules/documents/src/blob.js';
import type { DurableBlobStorage } from '../../../modules/documents/src/durable-blob-session.js';

/** Explicit synthetic local configuration; never inferred from files/environment. */
export interface SyntheticMinioOptions {
  readonly synthetic: true;
  readonly endPoint: '127.0.0.1' | 'localhost';
  readonly port: number;
  readonly useSSL: boolean;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly maxContentBytes?: number;
}

/** Constructs a real SDK client inside the adapter without performing object I/O.
 * Host owns separately admitted local provisioning and passes synthetic values.
 * Creating this binding neither provisions a bucket nor proves persistence.
 */
export function createMinioBlobStorage(
  options: SyntheticMinioOptions,
  tenantId: string,
): DurableBlobStorage {
  if (
    options.synthetic !== true ||
    (options.endPoint !== '127.0.0.1' && options.endPoint !== 'localhost') ||
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65535 ||
    typeof options.useSSL !== 'boolean' ||
    typeof options.accessKey !== 'string' ||
    options.accessKey.trim().length === 0 ||
    typeof options.secretKey !== 'string' ||
    options.secretKey.trim().length === 0
  ) {
    throw new BlobStoreError('explicit synthetic loopback object-store configuration required');
  }
  const client = new Client({
    endPoint: options.endPoint,
    port: options.port,
    useSSL: options.useSSL,
    accessKey: options.accessKey,
    secretKey: options.secretKey,
    region: 'us-east-1',
  });
  return new MinioBlobStorage(client, tenantId, options.maxContentBytes);
}

export class MinioBlobStorage implements DurableBlobStorage {
  public constructor(
    private readonly client: Pick<Client, 'getObject' | 'putObject' | 'statObject'>,
    private readonly tenantId: string,
    private readonly maxContentBytes = 16 * 1024 * 1024,
  ) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(tenantId)) {
      throw new BlobStoreError('a trusted tenant identifier is required');
    }
    if (!Number.isSafeInteger(maxContentBytes) || maxContentBytes < 0) {
      throw new BlobStoreError('invalid document object size limit');
    }
  }

  private key(ref: string): string {
    const hash = hashFromRef(ref);
    if (ref !== blobRefFor(hash)) throw new BlobStoreError('unsupported blob bucket');
    return `tenants/${this.tenantId}/${hash}`;
  }

  public async write(input: BlobPutInput): Promise<BlobStat> {
    if (
      input.synthetic !== true ||
      typeof input.bytes !== 'string' ||
      typeof input.mediaType !== 'string' ||
      input.mediaType.trim().length === 0 ||
      /[\r\n\0]/.test(input.mediaType)
    ) {
      throw new BlobStoreError('synthetic document bytes and media type are required');
    }
    const contentHash = hashContent(input.bytes);
    const stat: BlobStat = {
      ref: blobRefFor(contentHash),
      contentHash,
      contentBytes: contentByteLength(input.bytes),
      mediaType: input.mediaType,
    };
    if (stat.contentBytes > this.maxContentBytes)
      throw new BlobStoreError('document object too large');
    try {
      // Do not overwrite an existing object's media metadata on a retry/dedup.
      // This is not a cross-process lock: callers still serialize their operation.
      let exists = true;
      try {
        await this.client.statObject(blobBucket, this.key(stat.ref));
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error.code === 'NoSuchKey' || error.code === 'NotFound')
        ) {
          exists = false;
        } else {
          throw new BlobStoreError('document object existence check failed');
        }
      }
      if (exists) {
        const existing = await this.read(stat.ref);
        if (existing.contentBytes !== stat.contentBytes || existing.mediaType !== stat.mediaType) {
          throw new BlobIntegrityError('existing document object metadata conflict');
        }
        return { ...stat };
      }
      await this.client.putObject(
        blobBucket,
        this.key(stat.ref),
        Buffer.from(input.bytes, 'utf8'),
        stat.contentBytes,
        { 'Content-Type': input.mediaType },
      );
      const confirmed = await this.read(stat.ref);
      if (confirmed.contentBytes !== stat.contentBytes || confirmed.mediaType !== stat.mediaType) {
        throw new BlobIntegrityError('document object read-back metadata mismatch');
      }
      return { ...stat };
    } catch {
      throw new BlobStoreError('document object write or read-back failed');
    }
  }

  public async read(ref: string): Promise<BlobObject> {
    const key = this.key(ref);
    try {
      const stat = await this.client.statObject(blobBucket, key);
      if (!Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > this.maxContentBytes) {
        throw new BlobIntegrityError('invalid document object size');
      }
      const mediaType: unknown = stat.metaData['content-type'];
      if (
        typeof mediaType !== 'string' ||
        mediaType.trim().length === 0 ||
        /[\r\n\0]/.test(mediaType)
      ) {
        throw new BlobIntegrityError('missing document object media type');
      }
      const stream = await this.client.getObject(
        blobBucket,
        key,
        stat.versionId == null ? {} : { versionId: stat.versionId },
      );
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const value of stream) {
          const chunk: unknown = value;
          if (!(chunk instanceof Uint8Array))
            throw new BlobIntegrityError('invalid object byte stream');
          size += chunk.byteLength;
          if (size > this.maxContentBytes || size > stat.size) {
            throw new BlobIntegrityError('document object exceeds recorded size');
          }
          chunks.push(Buffer.from(chunk));
        }
      } finally {
        stream.destroy();
      }
      const raw = Buffer.concat(chunks);
      const bytes = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
      const contentHash = hashFromRef(ref);
      if (size !== stat.size || hashContent(bytes) !== contentHash) {
        throw new BlobIntegrityError('document object hash or size mismatch');
      }
      return { ref, contentHash, contentBytes: size, mediaType, bytes };
    } catch {
      // Do not forward provider errors which may contain sensitive request details.
      throw new BlobStoreError('document object unavailable or integrity verification failed');
    }
  }
}

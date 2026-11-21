/** Recording SDK calls only; no network, MinIO service or database is exercised. */
import { Readable } from 'node:stream';
import { Client } from 'minio';
import { describe, expect, it, vi } from 'vitest';
import { blobRefFor, hashContent } from '../../../modules/documents/src/blob.js';
import { openDurableBlobSession } from '../../../modules/documents/src/durable-blob-session.js';
import { MinioBlobStorage, createMinioBlobStorage } from './blob-store.js';
import type { SyntheticMinioOptions } from './blob-store.js';

const text = '\ufeffsynthetic-é-🧪';
const ref = blobRefFor(hashContent(text));
const key = `tenants/tenant-a/${hashContent(text)}`;

describe('native-options MinIO factory', () => {
  const options: SyntheticMinioOptions = {
    synthetic: true,
    endPoint: '127.0.0.1',
    port: 20100,
    useSSL: false,
    accessKey: 'synthetic-local-access',
    secretKey: 'synthetic-local-secret',
  };

  it('constructs the real SDK client without object I/O and exposes the native port', async () => {
    const stat = vi.spyOn(Client.prototype, 'statObject').mockResolvedValue({
      size: Buffer.byteLength(text),
      etag: 'synthetic',
      lastModified: new Date(0),
      metaData: { 'content-type': 'text/plain' },
      versionId: null,
    });
    const get = vi
      .spyOn(Client.prototype, 'getObject')
      .mockImplementation(async () => Readable.from([Buffer.from(text)]));
    const put = vi
      .spyOn(Client.prototype, 'putObject')
      .mockResolvedValue({ etag: 'synthetic', versionId: null });
    try {
      const storage = createMinioBlobStorage(options, 'tenant-a');
      expect(stat).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect((await storage.read(ref)).bytes).toBe(text);
      expect(stat).toHaveBeenCalledWith('documents', key);
      expect(get).toHaveBeenCalledWith('documents', key, {});
      expect(put).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    { synthetic: false },
    { endPoint: 'example.com' },
    { port: 0 },
    { port: 65536 },
    { port: 20100.5 },
    { accessKey: '' },
    { secretKey: '' },
    { useSSL: 'false' },
  ])('refuses invalid/remote/implicit configuration: %j', (delta) => {
    expect(() =>
      createMinioBlobStorage({ ...options, ...delta } as SyntheticMinioOptions, 'tenant-a'),
    ).toThrow('explicit synthetic loopback');
  });
});

function fixture(bytes = Buffer.from(text, 'utf8'), newObject = false) {
  const client = {
    getObject: vi.fn<Client['getObject']>().mockImplementation(async () => Readable.from([bytes])),
    putObject: vi
      .fn<Client['putObject']>()
      .mockResolvedValue({ etag: 'synthetic-etag', versionId: null }),
    statObject: vi.fn<Client['statObject']>().mockResolvedValue({
      size: bytes.length,
      etag: 'synthetic-etag',
      lastModified: new Date('2026-01-01T00:00:00Z'),
      metaData: { 'content-type': 'text/plain' },
      versionId: 'synthetic-v1',
    }),
  };
  if (newObject) client.statObject.mockRejectedValueOnce({ code: 'NoSuchKey' });
  return { client, storage: new MinioBlobStorage(client, 'tenant-a') };
}

describe('tenant-bound MinIO content-addressed adapter', () => {
  it('writes UTF-8 buffers with exact length and reads back before acknowledging', async () => {
    const { client, storage } = fixture(Buffer.from(text), true);
    const stat = await storage.write({ bytes: text, mediaType: 'text/plain', synthetic: true });
    expect(stat).toEqual({
      ref,
      contentHash: hashContent(text),
      contentBytes: Buffer.byteLength(text),
      mediaType: 'text/plain',
    });
    expect(client.putObject).toHaveBeenCalledWith(
      'documents',
      key,
      Buffer.from(text),
      Buffer.byteLength(text),
      { 'Content-Type': 'text/plain' },
    );
    expect(client.statObject).toHaveBeenCalledWith('documents', key);
    expect(client.getObject).toHaveBeenCalledWith('documents', key, { versionId: 'synthetic-v1' });
    expect((await storage.read(ref)).bytes).toBe(text);
  });

  it('uses tenant-prefixed keys for the same content address', async () => {
    const { client } = fixture();
    await new MinioBlobStorage(client, 'tenant-b').read(ref);
    expect(client.getObject).toHaveBeenCalledWith(
      'documents',
      `tenants/tenant-b/${hashContent(text)}`,
      { versionId: 'synthetic-v1' },
    );
    expect(client.getObject).not.toHaveBeenCalledWith('documents', key, expect.anything());
  });

  it('composes the actual adapter and native session lifecycle with a recording client', async () => {
    const { storage, client } = fixture(Buffer.from(text), true);
    const session = await openDurableBlobSession(storage, []);
    const stat = session.store.put({ bytes: text, mediaType: 'text/plain', synthetic: true });
    await session.persist();
    expect(client.putObject).toHaveBeenCalledTimes(1);
    expect(client.getObject).toHaveBeenCalledTimes(2);
    const fresh = await openDurableBlobSession(storage, [stat]);
    expect(fresh.store.get(stat.ref).bytes).toBe(text);
  });

  it('rejects invalid tenants, refs, media types and oversize/non-synthetic writes before I/O', async () => {
    const { client, storage } = fixture();
    expect(() => new MinioBlobStorage(client, '../tenant-b')).toThrow('tenant');
    expect(() => new MinioBlobStorage(client, 'tenant-a', -1)).toThrow('size limit');
    await expect(storage.read(ref.replace('documents', 'elsewhere'))).rejects.toThrow('bucket');
    await expect(storage.read('bad')).rejects.toThrow();
    await expect(
      storage.write({ bytes: text, mediaType: 'text/plain', synthetic: false as unknown as true }),
    ).rejects.toThrow('synthetic');
    await expect(
      storage.write({ bytes: text, mediaType: 'text/plain\r\nInjected: yes', synthetic: true }),
    ).rejects.toThrow('media');
    await expect(
      new MinioBlobStorage(client, 'tenant-a', 1).write({
        bytes: text,
        mediaType: 'text/plain',
        synthetic: true,
      }),
    ).rejects.toThrow('too large');
    expect(client.putObject).not.toHaveBeenCalled();
    expect(client.statObject).not.toHaveBeenCalled();
  });

  it.each(['hash', 'short', 'long', 'metadata', 'stream', 'utf8'] as const)(
    'refuses %s read-back without exposing provider details',
    async (fault) => {
      const { storage, client } = fixture(
        fault === 'utf8' ? Buffer.from([0xff]) : Buffer.from(text),
      );
      if (fault === 'hash')
        client.getObject.mockImplementation(async () =>
          Readable.from([Buffer.from('x'.repeat(Buffer.byteLength(text)))]),
        );
      if (fault === 'short')
        client.getObject.mockImplementation(async () => Readable.from([Buffer.alloc(0)]));
      if (fault === 'long')
        client.getObject.mockImplementation(async () =>
          Readable.from([Buffer.alloc(Buffer.byteLength(text) + 1)]),
        );
      if (fault === 'metadata')
        client.statObject.mockResolvedValue({
          size: Buffer.byteLength(text),
          etag: 'synthetic',
          lastModified: new Date(0),
          metaData: {},
        });
      if (fault === 'stream')
        client.getObject.mockImplementation(async () =>
          Readable.from(
            (async function* () {
              yield Buffer.alloc(0);
              throw new Error('SYNTHETIC_SECRET_NOT_FOR_LOGS');
            })(),
          ),
        );
      await expect(storage.read(ref)).rejects.toThrow('unavailable or integrity');
    },
  );

  it('rejects SDK write/read errors and media disagreement, retaining failure semantics', async () => {
    const { storage, client } = fixture(Buffer.from(text), true);
    client.putObject.mockRejectedValueOnce(new Error('SYNTHETIC_SECRET_NOT_FOR_LOGS'));
    await expect(
      storage.write({ bytes: text, mediaType: 'text/plain', synthetic: true }),
    ).rejects.toThrow('write or read-back failed');
    await expect(
      storage.write({ bytes: text, mediaType: 'application/pdf', synthetic: true }),
    ).rejects.toThrow('write or read-back failed');
    client.statObject.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(storage.read(ref)).rejects.toThrow('unavailable');
  });

  it('reuses existing verified content, refuses metadata conflicts and never writes after access denial', async () => {
    const { storage, client } = fixture();
    await storage.write({ bytes: text, mediaType: 'text/plain', synthetic: true });
    expect(client.putObject).not.toHaveBeenCalled();
    await expect(
      storage.write({ bytes: text, mediaType: 'application/pdf', synthetic: true }),
    ).rejects.toThrow('write or read-back');
    client.statObject.mockRejectedValueOnce({ code: 'AccessDenied' });
    await expect(
      storage.write({ bytes: text, mediaType: 'text/plain', synthetic: true }),
    ).rejects.toThrow('write or read-back');
    expect(client.putObject).not.toHaveBeenCalled();
  });

  it('supports zero bytes and unversioned stores, and closes the downloaded stream', async () => {
    const { storage, client } = fixture(Buffer.alloc(0));
    const stream = Readable.from([]);
    client.getObject.mockResolvedValueOnce(stream);
    client.statObject.mockResolvedValueOnce({
      size: 0,
      etag: 'synthetic',
      lastModified: new Date(0),
      metaData: { 'content-type': 'text/plain' },
      versionId: null,
    });
    const empty = blobRefFor(hashContent(''));
    expect((await storage.read(empty)).bytes).toBe('');
    expect(client.getObject).toHaveBeenCalledWith(
      'documents',
      `tenants/tenant-a/${hashContent('')}`,
      {},
    );
    expect(stream.destroyed).toBe(true);
  });
});

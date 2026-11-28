import { describe, expect, it } from 'vitest';
import { CPAAS_B_CONTRACT_VERSION, CpaasBSimClient, type CpaasBRequest } from './sim-client.js';

const request: CpaasBRequest = {
  tenantId: 'tenant-a',
  threadId: 'thread-1',
  messageId: 'message-1',
  attemptId: 'attempt-1',
  payloadRef: 'payload:1',
  owningAddressRef: 'number:1',
  authorityEpoch: 1,
  requestedAt: '2026-01-01T00:00:00Z',
};

function transportEchoing(overrides: Record<string, unknown>) {
  return {
    post: async (_path: string, body: Readonly<Record<string, unknown>>) => ({
      synthetic: true,
      response: {
        railId: 'RAIL-004',
        operation: 'send-message',
        idempotencyKey: body['idempotencyKey'],
        vendorVersion: CPAAS_B_CONTRACT_VERSION,
        effectKey: 'effect:1',
        receiptRef: 'receipt:1',
        status: 'accepted',
        effectState: 'landed',
        requiresReconciliation: false,
        retryAfterSeconds: null,
        synthetic: true,
        ...overrides,
      },
    }),
    get: async () => ({ synthetic: true, receipts: [] }),
  };
}

describe('Telnyx-class versioned double (RAIL-004)', () => {
  it('correlates a synthetic RAIL-004 result carrying the full ProviderResult shape', async () => {
    const client = new CpaasBSimClient(transportEchoing({}));
    await expect(client.send(request)).resolves.toStrictEqual({
      providerClass: 'telnyx-class',
      providerContractVersion: CPAAS_B_CONTRACT_VERSION,
      railId: 'RAIL-004',
      attemptId: 'attempt-1',
      effectKey: 'effect:1',
      receiptRef: 'receipt:1',
      status: 'accepted',
      effectState: 'landed',
      requiresReconciliation: false,
      retryAfterSeconds: null,
      synthetic: true,
    });
  });

  it('refuses a request missing a required field before ever calling the transport', async () => {
    let called = false;
    const client = new CpaasBSimClient({
      post: async () => {
        called = true;
        return {};
      },
      get: async () => ({ synthetic: true, receipts: [] }),
    });
    await expect(client.send({ ...request, owningAddressRef: '' })).rejects.toThrow(
      /owningAddressRef/,
    );
    expect(called).toBe(false);
  });

  it('refuses vendor version drift', async () => {
    const client = new CpaasBSimClient(transportEchoing({ vendorVersion: 'drift' }));
    await expect(client.send(request)).rejects.toThrow(/vendor version drifted/);
  });

  it('refuses an unknown status outside the closed vocabulary', async () => {
    const client = new CpaasBSimClient(transportEchoing({ status: 'delivered-somehow' }));
    await expect(client.send(request)).rejects.toThrow(/status is not in the closed vocabulary/);
  });

  it('refuses an uncertain/unknown effect that does not require reconciliation', async () => {
    const client = new CpaasBSimClient(
      transportEchoing({
        status: 'uncertain',
        effectState: 'unknown',
        requiresReconciliation: false,
      }),
    );
    await expect(client.send(request)).rejects.toThrow(/requiresReconciliation must be true/);
  });

  it('refuses an incoherent status/effectState pair (accepted must land or partial-land)', async () => {
    const client = new CpaasBSimClient(
      transportEchoing({ status: 'accepted', effectState: 'not-landed' }),
    );
    await expect(client.send(request)).rejects.toThrow(/incoherent/);
  });

  it('refuses a malformed envelope', async () => {
    const client = new CpaasBSimClient({
      post: async () => 'not-an-object',
      get: async () => ({ synthetic: true, receipts: [] }),
    });
    await expect(client.send(request)).rejects.toThrow(/malformed envelope/);
  });

  it('drains receipts correlated to a prior send, in delivery order, without folding duplicates', async () => {
    let sentIdempotencyKey = '';
    const client = new CpaasBSimClient({
      post: async (_path, body) => {
        sentIdempotencyKey = body['idempotencyKey'] as string;
        return {
          synthetic: true,
          response: {
            railId: 'RAIL-004',
            operation: 'send-message',
            idempotencyKey: sentIdempotencyKey,
            vendorVersion: CPAAS_B_CONTRACT_VERSION,
            effectKey: 'effect:1',
            receiptRef: 'receipt:1',
            status: 'accepted',
            effectState: 'landed',
            requiresReconciliation: false,
            retryAfterSeconds: null,
            synthetic: true,
          },
        };
      },
      get: async () => ({
        synthetic: true,
        receipts: [
          {
            synthetic: true,
            railId: 'RAIL-004',
            effectKey: 'effect:1',
            idempotencyKey: sentIdempotencyKey,
            receiptRef: 'receipt:1',
            outcome: 'delivered',
            emittedAt: '2026-01-01T00:00:05Z',
            providerSeq: 1,
          },
          {
            synthetic: true,
            railId: 'RAIL-004',
            effectKey: 'effect:1',
            idempotencyKey: sentIdempotencyKey,
            receiptRef: 'receipt:1-dup',
            outcome: 'delivered',
            emittedAt: '2026-01-01T00:00:03Z',
            providerSeq: 0,
          },
        ],
      }),
    });
    await client.send(request);
    const receipts = await client.drainReceipts();
    expect(receipts).toHaveLength(2);
    expect(receipts.map((receipt) => receipt.receiptEventKey)).toStrictEqual([
      'receipt:1',
      'receipt:1-dup',
    ]);
    expect(receipts.every((receipt) => receipt.attemptId === 'attempt-1')).toBe(true);
  });

  it('refuses a receipt this client never sent (no correlation)', async () => {
    const client = new CpaasBSimClient({
      post: async () => ({}),
      get: async () => ({
        synthetic: true,
        receipts: [
          {
            synthetic: true,
            railId: 'RAIL-004',
            effectKey: 'effect:orphan',
            idempotencyKey: 'never-sent',
            receiptRef: 'receipt:orphan',
            outcome: 'delivered',
            emittedAt: '2026-01-01T00:00:05Z',
            providerSeq: 1,
          },
        ],
      }),
    });
    await expect(client.drainReceipts()).rejects.toThrow(/correlates to no attempt/);
  });

  it('refuses a cross-rail receipt', async () => {
    let sentIdempotencyKey = '';
    const client = new CpaasBSimClient({
      post: async (_path, body) => {
        sentIdempotencyKey = body['idempotencyKey'] as string;
        return {
          synthetic: true,
          response: {
            railId: 'RAIL-004',
            operation: 'send-message',
            idempotencyKey: sentIdempotencyKey,
            vendorVersion: CPAAS_B_CONTRACT_VERSION,
            effectKey: 'effect:1',
            receiptRef: 'receipt:1',
            status: 'accepted',
            effectState: 'landed',
            requiresReconciliation: false,
            retryAfterSeconds: null,
            synthetic: true,
          },
        };
      },
      get: async () => ({
        synthetic: true,
        receipts: [
          {
            synthetic: true,
            railId: 'RAIL-009',
            effectKey: 'effect:1',
            idempotencyKey: sentIdempotencyKey,
            receiptRef: 'receipt:1',
            outcome: 'delivered',
            emittedAt: '2026-01-01T00:00:05Z',
            providerSeq: 1,
          },
        ],
      }),
    });
    await client.send(request);
    await expect(client.drainReceipts()).rejects.toThrow(/does not belong to this rail/);
  });
});

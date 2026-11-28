/**
 * Black-box parity suite (WP-044): every case in
 * `modules/comms/fixtures/cpaas-parity-corpus.v1.json` naming RAIL-004 is run
 * here through the REAL `CpaasBSimClient`, driven by a fake transport that
 * wraps the corpus's neutral request/response/receipt shapes into RAIL-004's
 * own envelope grammar. `adapters/esp/src/parity.test.ts` runs the same
 * corpus's RAIL-009 cases through the real `EspSimClient`; every case naming
 * both rails asserts byte-for-byte identical normalized behavior on both.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CPAAS_B_CONTRACT_VERSION, CpaasBSimClient, type CpaasBRequest } from './sim-client.js';

const RAIL_ID = 'RAIL-004';
const OPERATION = 'send-message';
/** Matches the private vendor-pin constant this rail's client checks against. */
const VENDOR_PINNED_VERSION = CPAAS_B_CONTRACT_VERSION;

interface TransportSpec {
  readonly rawIsMalformed?: boolean;
  readonly responseIsMalformed?: boolean;
  readonly envelopeOverrides?: Record<string, unknown>;
  readonly responseOverrides?: Record<string, unknown>;
}

interface ReceiptSpec {
  readonly outcome: string;
  readonly sequence: number;
  readonly emittedAt: string;
  readonly syntheticOverride?: boolean;
  readonly railIdOverride?: string;
  readonly idempotencyKeyOverride?: string;
}

interface ExpectedResult {
  readonly status: string;
  readonly effectState: string;
  readonly requiresReconciliation: boolean;
  readonly retryAfterSeconds: number | null;
  readonly receiptRefPresent: boolean;
}

interface ParityCase {
  readonly caseId: string;
  readonly description: string;
  readonly rails: readonly string[];
  readonly requestPatch?: Record<string, Record<string, unknown>>;
  readonly transport?: TransportSpec;
  readonly secondSend?: { readonly transport?: TransportSpec };
  readonly priorSend?: boolean;
  readonly receipts?: readonly ReceiptSpec[];
  readonly receiptsEnvelopeRaw?: unknown;
  readonly receiptsArrayRaw?: unknown;
  readonly expect: {
    readonly outcome: 'refusal' | 'result' | 'result-sequence' | 'receipts';
    readonly refusalMessagePattern?: string;
    readonly result?: ExpectedResult;
    readonly results?: readonly ExpectedResult[];
    readonly sameIdempotencyKey?: boolean;
    readonly receiptOutcomes?: readonly string[];
  };
}

interface Corpus {
  readonly corpusVersion: string;
  readonly synthetic: boolean;
  readonly cases: readonly ParityCase[];
}

const corpusUrl = new URL(
  '../../../modules/comms/fixtures/cpaas-parity-corpus.v1.json',
  import.meta.url,
);
const corpus = JSON.parse(readFileSync(fileURLToPath(corpusUrl), 'utf8')) as Corpus;

function baseRequest(caseId: string): CpaasBRequest {
  return {
    tenantId: `tenant-${caseId}`,
    threadId: `thread-${caseId}`,
    messageId: `message-${caseId}`,
    attemptId: `attempt-${caseId}`,
    payloadRef: 'notification:parity',
    owningAddressRef: 'number:parity',
    authorityEpoch: 1,
    requestedAt: '2026-01-01T00:00:00Z',
  };
}

function buildRequest(parityCase: ParityCase): CpaasBRequest {
  const request: Record<string, unknown> = { ...baseRequest(parityCase.caseId) };
  const patch = parityCase.requestPatch?.[RAIL_ID];
  if (patch !== undefined) {
    for (const [key, value] of Object.entries(patch)) {
      if (key === '__extra') continue;
      request[key] = value;
    }
    const extra = patch['__extra'];
    if (extra !== undefined && typeof extra === 'object' && extra !== null) {
      Object.assign(request, extra);
    }
  }
  return request as unknown as CpaasBRequest;
}

function buildRawResponse(idempotencyKey: string, spec: TransportSpec | undefined): unknown {
  if (spec?.rawIsMalformed === true) {
    return 'not-an-object';
  }
  const baseResponse: Record<string, unknown> = {
    railId: RAIL_ID,
    operation: OPERATION,
    idempotencyKey,
    vendorVersion: VENDOR_PINNED_VERSION,
    effectKey: `effect:${idempotencyKey}`,
    receiptRef: `receipt:${idempotencyKey}`,
    status: 'accepted',
    effectState: 'landed',
    requiresReconciliation: false,
    retryAfterSeconds: null,
    synthetic: true,
    ...(spec?.responseOverrides ?? {}),
  };
  const response = spec?.responseIsMalformed === true ? 'not-an-object' : baseResponse;
  return { synthetic: true, response, ...(spec?.envelopeOverrides ?? {}) };
}

function buildReceiptsEnvelope(capturedIdempotencyKey: string, parityCase: ParityCase): unknown {
  if (parityCase.receiptsEnvelopeRaw !== undefined) {
    return parityCase.receiptsEnvelopeRaw;
  }
  const receipts = (parityCase.receipts ?? []).map((receipt, index) => ({
    synthetic: receipt.syntheticOverride ?? true,
    railId: receipt.railIdOverride ?? RAIL_ID,
    effectKey: `effect:${capturedIdempotencyKey}`,
    idempotencyKey: receipt.idempotencyKeyOverride ?? capturedIdempotencyKey,
    receiptRef: `receipt:${parityCase.caseId}:${String(index)}`,
    outcome: receipt.outcome,
    emittedAt: receipt.emittedAt,
    providerSeq: receipt.sequence,
  }));
  const receiptsField =
    parityCase.receiptsArrayRaw !== undefined ? parityCase.receiptsArrayRaw : receipts;
  return { synthetic: true, receipts: receiptsField };
}

function assertResult(
  result: {
    readonly status: string;
    readonly effectState: string;
    readonly requiresReconciliation: boolean;
    readonly retryAfterSeconds: number | null;
    readonly receiptRef: string | null;
  },
  expected: ExpectedResult,
): void {
  expect(result.status).toBe(expected.status);
  expect(result.effectState).toBe(expected.effectState);
  expect(result.requiresReconciliation).toBe(expected.requiresReconciliation);
  expect(result.retryAfterSeconds).toBe(expected.retryAfterSeconds);
  expect(result.receiptRef !== null).toBe(expected.receiptRefPresent);
}

const cpaasBCases = corpus.cases.filter((parityCase) => parityCase.rails.includes(RAIL_ID));

describe('cpaas-b parity corpus (RAIL-004, cpaas-parity-corpus.v1.json)', () => {
  it('loaded at least one applicable case', () => {
    expect(cpaasBCases.length).toBeGreaterThan(0);
  });

  for (const parityCase of cpaasBCases) {
    it(`${parityCase.caseId}: ${parityCase.description}`, async () => {
      let capturedIdempotencyKey = '';
      const transport = {
        post: async (_path: string, body: Readonly<Record<string, unknown>>) => {
          capturedIdempotencyKey = body['idempotencyKey'] as string;
          return buildRawResponse(capturedIdempotencyKey, parityCase.transport);
        },
        get: async () => buildReceiptsEnvelope(capturedIdempotencyKey, parityCase),
      };
      const client = new CpaasBSimClient(transport);
      const isReceiptCase =
        parityCase.receipts !== undefined ||
        parityCase.receiptsEnvelopeRaw !== undefined ||
        parityCase.receiptsArrayRaw !== undefined;

      if (parityCase.expect.outcome === 'refusal') {
        const pattern = new RegExp(parityCase.expect.refusalMessagePattern ?? '.*');
        if (isReceiptCase) {
          if (parityCase.priorSend === true) {
            await client.send(buildRequest(parityCase));
          }
          await expect(client.drainReceipts()).rejects.toThrow(pattern);
        } else {
          await expect(client.send(buildRequest(parityCase))).rejects.toThrow(pattern);
        }
        return;
      }

      if (parityCase.expect.outcome === 'result') {
        const result = await client.send(buildRequest(parityCase));
        expect(result.railId).toBe(RAIL_ID);
        expect(result.providerClass).toBe('telnyx-class');
        expect(result.synthetic).toBe(true);
        assertResult(result, parityCase.expect.result as ExpectedResult);
        return;
      }

      if (parityCase.expect.outcome === 'result-sequence') {
        const request = buildRequest(parityCase);
        const first = await client.send(request);
        const firstKey = capturedIdempotencyKey;

        const secondTransport = {
          post: async (_path: string, body: Readonly<Record<string, unknown>>) => {
            capturedIdempotencyKey = body['idempotencyKey'] as string;
            return buildRawResponse(capturedIdempotencyKey, parityCase.secondSend?.transport);
          },
          get: async () => ({ synthetic: true, receipts: [] }),
        };
        const secondClient = new CpaasBSimClient(secondTransport);
        const second = await secondClient.send(request);
        const secondKey = capturedIdempotencyKey;

        const [expectedFirst, expectedSecond] = parityCase.expect.results as readonly [
          ExpectedResult,
          ExpectedResult,
        ];
        assertResult(first, expectedFirst);
        assertResult(second, expectedSecond);
        if (parityCase.expect.sameIdempotencyKey === true) {
          expect(secondKey).toBe(firstKey);
        }
        expect(second.attemptId).toBe(first.attemptId);
        return;
      }

      if (parityCase.expect.outcome === 'receipts') {
        if (parityCase.priorSend === true) {
          await client.send(buildRequest(parityCase));
        }
        const receipts = await client.drainReceipts();
        expect(receipts.map((receipt) => receipt.outcome)).toStrictEqual(
          parityCase.expect.receiptOutcomes,
        );
        for (const receipt of receipts) {
          expect(receipt.railId).toBe(RAIL_ID);
          expect(receipt.synthetic).toBe(true);
        }
      }
    });
  }
});

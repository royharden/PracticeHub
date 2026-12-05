import { TwilioSimClient } from '../../../adapters/cpaas-twilio/src/sim-client.js';
import { VendorSimEngine } from '../../../sims/vendor-sim-kit/src/engine.js';
import { InMemorySimStateStore } from '../../../sims/vendor-sim-kit/src/store.js';
import { twilioSim } from '../../../sims/vendor-simulator/src/rails.js';

import type { MessagesRail } from './messages-service.js';

/**
 * The Twilio-class simulator (RAIL-003) bound inside the server process, behind its own adapter.
 * No socket is opened and nothing leaves the process. The simulator's ledger is in memory:
 * threads and delivery states live in PostgreSQL.
 */
export function createSimulatedSmsRail(): MessagesRail {
  const engine = new VendorSimEngine({ rails: [twilioSim], store: new InMemorySimStateStore() });
  const client = new TwilioSimClient({
    post: async (_path, body) => ({
      synthetic: true,
      response: engine.dispatch({
        railId: 'RAIL-003',
        operation: 'send-message',
        idempotencyKey: String(body['idempotencyKey']),
        payloadRef: String(body['payloadRef']),
        requestedAt: String(body['requestedAt']),
        payload: body['payload'],
        synthetic: true,
      }),
    }),
    get: async () => ({ synthetic: true }),
  });
  return {
    sendMessage: (request) => client.sendMessage(request),
    async drainReceipts() {
      // Only the rail's first receipt for an effect reports its delivery.
      return engine
        .drainReceipts('RAIL-003')
        .filter((receipt) => receipt.kind === 'primary')
        .map(({ receiptRef, effectKey }) => ({ receiptRef, effectKey }));
    },
  };
}

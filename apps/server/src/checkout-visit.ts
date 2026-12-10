import { createHash } from 'node:crypto';

import type { Queryable } from '../../../modules/events/src/store.js';

/**
 * The join between a visit and its checkout (B-10b). Nothing is stored for it: a checkout taken
 * for a visit gets an id derived from the visit alone, so there is one checkout per visit, and
 * "paid" is read from that checkout's orders.
 */

export function validVisitRef(value: unknown): value is string {
  return typeof value === 'string' && /^visit-[a-f0-9]{24}$/.test(value);
}

/** Same shape as every checkout id; the visit side computes it without asking checkout. */
export function visitCheckoutId(tenantId: string, visitId: string): string {
  return `checkout-${createHash('sha256')
    .update(`${tenantId}|visit|${visitId}`)
    .digest('hex')
    .slice(0, 24)}`;
}

/** The visit's patient and whether its note is signed, or undefined when it is not this tenant's. */
export async function loadVisitForCheckout(
  exec: Queryable,
  tenantId: string,
  visitId: string,
): Promise<{ readonly patientRef: string; readonly signed: boolean } | undefined> {
  const result = await exec.query(
    `SELECT v.person_id,
            EXISTS (SELECT 1 FROM encounters.visit_note n
                     WHERE n.tenant_id = v.tenant_id AND n.visit_id = v.visit_id
                       AND n.amendment_reason IS NULL
                       AND n.state = 'signed-in-authority') AS signed
       FROM encounters.visit v
      WHERE v.tenant_id = $1 AND v.visit_id = $2`,
    [tenantId, visitId],
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : { patientRef: String(row['person_id']), signed: row['signed'] === true };
}

/** Of these visits, the ones whose checkout is paid in full and not refunded. */
export async function loadPaidVisits(
  exec: Queryable,
  tenantId: string,
  visitIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (visitIds.length === 0) return new Set();
  const byCheckout = new Map(
    visitIds.map((visitId) => [visitCheckoutId(tenantId, visitId), visitId]),
  );
  const result = await exec.query(
    `SELECT left(order_id, 33) AS checkout_id
       FROM catalog_cash.paid_service_order
      WHERE tenant_id = $1 AND left(order_id, 33) = ANY($2::text[])
      GROUP BY 1
     HAVING bool_and(state = 'reconciled')`,
    [tenantId, [...byCheckout.keys()]],
  );
  return new Set(
    result.rows.flatMap((row) => {
      const visitId = byCheckout.get(String(row['checkout_id']));
      return visitId === undefined ? [] : [visitId];
    }),
  );
}

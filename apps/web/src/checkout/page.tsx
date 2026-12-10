import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

import type {
  CheckoutAccount,
  CheckoutBalance,
  CheckoutCard,
  CheckoutPatient,
  CheckoutReceipt,
  CheckoutResult,
  CheckoutVisit,
  PriceListItem,
} from '../../../server/src/checkout-types.js';
import type { MountPage, PageShell } from '../home/page-contract.js';
import './style.css';

/** Minor units to a price, by exact integer division: no fraction of a cent is ever shown. */
export function formatMoney(amountMinor: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amountMinor / 100);
}

class CheckoutCallError extends Error {
  public constructor(
    message: string,
    public readonly code: string | undefined,
  ) {
    super(message);
  }
}

async function call<T>(shell: PageShell, route: string, body?: unknown): Promise<T> {
  const response = await shell.api(`/api/checkout/${route}`, body);
  const value = (await response.json()) as T & { error?: { code?: unknown; message?: unknown } };
  if (!response.ok) {
    throw new CheckoutCallError(
      typeof value.error?.message === 'string'
        ? value.error.message
        : 'The operation could not be confirmed.',
      typeof value.error?.code === 'string' ? value.error.code : undefined,
    );
  }
  return value;
}

/** `/checkout?visit=<id>`: the visit this payment is for (B-10b). The server names its patient. */
function visitFromAddress(): string | null {
  const visitId = new URLSearchParams(window.location.search).get('visit');
  return visitId !== null && /^visit-[a-f0-9]{24}$/.test(visitId) ? visitId : null;
}

export function CheckoutPage({ shell }: { shell: PageShell }) {
  const [forVisit] = useState(visitFromAddress);
  const [priceList, setPriceList] = useState<readonly PriceListItem[]>([]);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [patients, setPatients] = useState<readonly CheckoutPatient[]>([]);
  const [patientRef, setPatientRef] = useState('');
  const [card, setCard] = useState<CheckoutCard>('sim-card-approve');
  const [receipts, setReceipts] = useState<readonly CheckoutReceipt[]>([]);
  const [balance, setBalance] = useState<CheckoutBalance>();
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState({ text: 'Loading the price list…', error: false });

  async function act(operation: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    try {
      setNotice({ text: await operation(), error: false });
    } catch (caught) {
      // A stated decline or refusal is final for this attempt; anything else keeps the request
      // identity, so pressing the button again cannot charge twice.
      if (caught instanceof CheckoutCallError && caught.code !== 'dependency-unavailable') {
        setRequestId(crypto.randomUUID());
      }
      setNotice({
        text: caught instanceof Error ? caught.message : 'The operation could not be confirmed.',
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }

  async function loadAccount(patient: string) {
    const account = await call<CheckoutAccount>(shell, 'account', { patientRef: patient });
    setReceipts(account.receipts);
    setBalance(account.balance);
  }

  function settled(result: CheckoutResult) {
    setReceipts((current) => [
      result.receipt,
      // Only this patient's other receipts stay, so the list never shows two patients at once.
      ...current.filter(
        (receipt) =>
          receipt.checkoutId !== result.receipt.checkoutId &&
          receipt.patientRef === result.receipt.patientRef,
      ),
    ]);
    setBalance(result.balance);
  }

  useEffect(() => {
    void act(async () => {
      setPriceList(await call<readonly PriceListItem[]>(shell, 'price-list'));
      const listed = await call<readonly CheckoutPatient[]>(shell, 'patients');
      setPatients(listed);
      const visit = forVisit ? await call<CheckoutVisit>(shell, `visit/${forVisit}`) : null;
      if (visit && !visit.signed) {
        setPatientRef('');
        return 'This visit can be paid for after its note is signed.';
      }
      const first = visit
        ? listed.find((entry) => entry.patientRef === visit.patientRef)
        : listed[0];
      if (first === undefined) {
        return forVisit
          ? 'This visit is unavailable for this session.'
          : 'This practice has no active patients.';
      }
      setPatientRef(first.patientRef);
      await loadAccount(first.patientRef);
      return forVisit
        ? `Checkout for the visit of ${first.name}. Pick the services, then take the payment.`
        : 'Pick the services, then take the simulated card payment.';
    });
    // Runs once: the shell mounts this page with one connection.
  }, []);

  const chosen = priceList.filter((item) => selected.includes(item.offerRef));
  const total = chosen.reduce((sum, item) => sum + item.amountMinor, 0);

  function pay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void act(async () => {
      const result = await call<CheckoutResult>(shell, 'pay', {
        requestId,
        patientRef,
        offerRefs: selected,
        card,
        ...(forVisit ? { visitId: forVisit } : {}),
      });
      settled(result);
      setSelected([]);
      setRequestId(crypto.randomUUID());
      return `Payment taken: ${formatMoney(result.receipt.totalMinor, result.receipt.currency)}. Receipt ${result.receipt.checkoutId}.`;
    });
  }

  function refund(receipt: CheckoutReceipt) {
    void act(async () => {
      const result = await call<CheckoutResult>(shell, 'refund', {
        checkoutId: receipt.checkoutId,
      });
      settled(result);
      return `Refund made: ${formatMoney(result.receipt.totalMinor, result.receipt.currency)} returned.`;
    });
  }

  return (
    <div className="checkout">
      <h1>Checkout</h1>
      <p>Simulated card payments on synthetic data. No real card is charged.</p>
      <p
        role={notice.error ? 'alert' : 'status'}
        aria-live="polite"
        className={notice.error ? 'checkout-notice checkout-error' : 'checkout-notice'}
      >
        {notice.text}
      </p>
      <form onSubmit={pay} aria-labelledby="checkout-pay-title">
        <h2 id="checkout-pay-title">Take a payment</h2>
        <label>
          Patient
          <select
            name="patientRef"
            value={patientRef}
            required
            disabled={busy || forVisit !== null}
            onChange={(event) => {
              const next = event.target.value;
              setPatientRef(next);
              void act(async () => {
                await loadAccount(next);
                return `Showing receipts for ${patients.find((entry) => entry.patientRef === next)?.name ?? next}.`;
              });
            }}
          >
            {patients.map((entry) => (
              <option key={entry.patientRef} value={entry.patientRef}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>Price list</legend>
          {priceList.length === 0 ? (
            <p>No services on this practice&apos;s price list.</p>
          ) : (
            priceList.map((item) => (
              <label key={item.offerRef} className="checkout-check">
                <input
                  type="checkbox"
                  name="offer"
                  value={item.offerRef}
                  checked={selected.includes(item.offerRef)}
                  onChange={(event) =>
                    setSelected((current) =>
                      event.target.checked
                        ? [...current, item.offerRef]
                        : current.filter((offerRef) => offerRef !== item.offerRef),
                    )
                  }
                />{' '}
                {item.name} — {formatMoney(item.amountMinor, item.currency)}
              </label>
            ))
          )}
        </fieldset>
        <p>
          Total: <strong data-testid="checkout-total">{formatMoney(total, 'USD')}</strong>
        </p>
        <label>
          Simulated card
          <select
            name="card"
            value={card}
            onChange={(event) => setCard(event.target.value as CheckoutCard)}
          >
            <option value="sim-card-approve">Simulated card — approves</option>
            <option value="sim-card-decline">Simulated card — declines</option>
          </select>
        </label>
        <button type="submit" disabled={busy || selected.length === 0 || patientRef === ''}>
          Take payment
        </button>
      </form>
      <section aria-labelledby="checkout-balance-title">
        <h2 id="checkout-balance-title">Balance</h2>
        <p>
          Card payments held for this patient:{' '}
          <strong data-testid="checkout-balance">
            {balance ? formatMoney(balance.amountMinor, balance.currency) : '—'}
          </strong>
        </p>
      </section>
      <section aria-labelledby="checkout-receipts-title">
        <h2 id="checkout-receipts-title">Receipts</h2>
        {receipts.length === 0 ? (
          <p>No payments recorded for this patient.</p>
        ) : (
          receipts.map((receipt) => (
            <article key={receipt.checkoutId} aria-label={`Receipt ${receipt.checkoutId}`}>
              <table>
                <caption>
                  Receipt {receipt.checkoutId} · {receipt.status === 'paid' ? 'Paid' : 'Refunded'} ·{' '}
                  {receipt.paidAt.replace('T', ' ').replace('Z', ' UTC')}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Service</th>
                    <th scope="col">Price</th>
                  </tr>
                </thead>
                <tbody>
                  {receipt.lines.map((line) => (
                    <tr key={line.offerRef}>
                      <td>{line.name}</td>
                      <td>{formatMoney(line.amountMinor, line.currency)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">Total</th>
                    <td>{formatMoney(receipt.totalMinor, receipt.currency)}</td>
                  </tr>
                </tfoot>
              </table>
              <button
                type="button"
                disabled={busy || receipt.status !== 'paid'}
                onClick={() => refund(receipt)}
              >
                {receipt.status === 'paid' ? 'Refund payment' : 'Refunded'}
              </button>
            </article>
          ))
        )}
      </section>
    </div>
  );
}

export const mount: MountPage = (root, shell) => {
  createRoot(root).render(<CheckoutPage shell={shell} />);
};

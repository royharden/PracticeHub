import '../staff/style.css';
import { auditEntries, mountAuditTrail } from '../audit/audit-view.js';
import { mountActivationConsole } from './index.js';
import type {
  ActivationConsolePortV1,
  ActivationConsoleSnapshotV1,
  ActivationTransitionResultV1,
} from './index.js';

// Browser entry of the administrator's matrix page. The server sends this page only to the
// enrolled administrator's cookie and writes the CSRF value into the meta element; the cookie
// itself is never readable here. Every state shown comes from the snapshot endpoint.
const snapshotPath = '/api/activation-admin/snapshot';
const transitionPath = '/api/activation-admin/transition';
const auditPath = '/api/activation-admin/audit';
const auditTrailPath = '/api/activation-admin/audit-trail';
const tenantId = 'northwind-synthetic';

export function createAdminPort(csrf: string, request: typeof fetch): ActivationConsolePortV1 {
  return {
    async loadSnapshot() {
      const response = await request(snapshotPath, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('The activation snapshot is unavailable.');
      return (await response.json()) as ActivationConsoleSnapshotV1;
    },
    async requestTransition(transition) {
      const response = await request(transitionPath, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-activation-admin-csrf': csrf },
        body: JSON.stringify(transition),
      });
      // 200 is an accepted or pending decision, 403 a refused one; both carry the result. Any
      // other answer, or a 403 without a decision (origin or CSRF refusal), is not a decision.
      if (response.status === 200 || response.status === 403) {
        const body = (await response.json()) as Partial<ActivationTransitionResultV1>;
        if (
          (body.status === 'accepted' || body.status === 'refused' || body.status === 'pending') &&
          Array.isArray(body.reasons)
        )
          return { status: body.status, reasons: body.reasons };
      }
      throw new Error('The transition could not be confirmed.');
    },
  };
}

export async function startAdminConsole(page: Document, request: typeof fetch): Promise<void> {
  const host = page.getElementById('activation-console');
  const status = page.getElementById('activation-status');
  const csrf = page.querySelector('meta[name="ph-activation-admin-csrf"]')?.getAttribute('content');
  if (host === null || status === null) throw new Error('Activation page is incomplete.');
  if (!csrf) {
    status.textContent = 'This page was not issued to an activation administrator.';
    return;
  }
  // The server sends this same page at the audit address; there it shows the trail instead.
  if (page.location.pathname === auditPath) {
    const heading = page.querySelector('h1');
    if (heading !== null) heading.textContent = 'Audit';
    page.title = 'PracticeHub audit';
    await mountAuditTrail(host, async () => {
      const response = await request(auditTrailPath, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('The audit trail is unavailable.');
      return auditEntries(await response.json());
    }).refresh();
    status.textContent = 'Audit page loaded.';
    return;
  }
  const port = createAdminPort(csrf, request);
  try {
    mountActivationConsole(host, await port.loadSnapshot(tenantId), port);
    status.textContent = 'Activation matrix loaded.';
  } catch {
    status.textContent = 'The activation matrix could not be loaded. Reload to try again.';
  }
}

if (typeof document !== 'undefined' && document.getElementById('activation-console') !== null) {
  void startAdminConsole(document, (input, init) => fetch(input, init));
}

/// <reference lib="dom" />
import type { MountPage } from '../home/page-contract.js';
import { auditEntries, mountAuditTrail } from './audit-view.js';

/** The administrator's audit page inside the shell. The server decides who may read the rows. */
export const mount: MountPage = (root, shell) => {
  const page = root.ownerDocument;
  const heading = page.createElement('h1');
  heading.textContent = 'Audit';
  const host = page.createElement('div');
  root.replaceChildren(heading, host);
  void mountAuditTrail(host, async () => {
    const response = await shell.api('/api/audit-log/entries');
    if (!response.ok) throw new Error('The audit trail is unavailable.');
    return auditEntries(await response.json());
  }).refresh();
};

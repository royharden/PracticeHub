import { expect, it } from 'vitest';

import { auditEntries, filterByPatient, patientsIn, renderAuditTrail } from './audit-view.js';

const row = (auditId: string, patient: string | null, outcome = 'allow') => ({
  auditId,
  when: '2026-12-05T10:00:00Z',
  who: 'np-morgan-lee',
  what: 'document-filed',
  about: 'document-1',
  patient,
  outcome,
});
const entries = [row('a', 'np-alex-rivera'), row('b', null, 'deny'), row('c', 'np-casey-rivera')];

it('shows every row with no patient chosen and only that patient otherwise', () => {
  expect(patientsIn(entries)).toEqual(['np-alex-rivera', 'np-casey-rivera']);
  expect(filterByPatient(entries, '').map((entry) => entry.auditId)).toEqual(['a', 'b', 'c']);
  expect(filterByPatient(entries, 'np-alex-rivera').map((entry) => entry.auditId)).toEqual(['a']);
  const html = renderAuditTrail(entries, 'np-alex-rivera', 'Audit trail filtered.', false);
  expect(html).toContain('1 of 3 entries for np-alex-rivera');
  expect(html).not.toContain('<td data-outcome="deny">');
});

it('refuses a malformed audit answer instead of showing part of it', () => {
  expect(auditEntries({ entries })).toEqual(entries);
  expect(() => auditEntries({ entries: [{ ...entries[0], who: 7 }] })).toThrow('Invalid');
  expect(() => auditEntries({ error: 'admin-session-required' })).toThrow('Invalid');
});

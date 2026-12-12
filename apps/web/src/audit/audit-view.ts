/// <reference lib="dom" />

/** One audit row as the administrator's audit endpoint returns it. References only. */
export interface AuditTrailEntry {
  readonly auditId: string;
  readonly when: string;
  readonly who: string;
  readonly what: string;
  readonly about: string | null;
  readonly patient: string | null;
  readonly outcome: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isEntry(value: unknown): value is AuditTrailEntry {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  const optional = (field: unknown) => field === null || typeof field === 'string';
  return (
    ['auditId', 'when', 'who', 'what', 'outcome'].every((key) => typeof row[key] === 'string') &&
    optional(row['about']) &&
    optional(row['patient'])
  );
}

/** Copy and validate at the display boundary; a malformed answer is an error, never a guess. */
export function auditEntries(body: unknown): AuditTrailEntry[] {
  const entries = (body as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries) || !entries.every(isEntry))
    throw new Error('Invalid audit trail response.');
  return entries.map(({ auditId, when, who, what, about, patient, outcome }) => ({
    auditId,
    when,
    who,
    what,
    about,
    patient,
    outcome,
  }));
}

/** The patients named in the trail, for the filter. */
export function patientsIn(entries: readonly AuditTrailEntry[]): string[] {
  return [
    ...new Set(entries.flatMap((entry) => (entry.patient === null ? [] : [entry.patient]))),
  ].sort();
}

/** An empty patient shows every row; otherwise only rows about that patient. */
export function filterByPatient(
  entries: readonly AuditTrailEntry[],
  patient: string,
): AuditTrailEntry[] {
  return entries.filter((entry) => patient === '' || entry.patient === patient);
}

export function renderAuditTrail(
  entries: readonly AuditTrailEntry[],
  patient: string,
  message: string,
  busy: boolean,
): string {
  const shown = filterByPatient(entries, patient);
  const cell = (value: string | null) => `<td>${value === null ? '—' : escapeHtml(value)}</td>`;
  return `<section data-audit-trail aria-labelledby="audit-trail-title" aria-busy="${busy}">
    <style>
      [data-audit-trail] .audit-rows { overflow-x: auto; margin-top: 1rem; }
      [data-audit-trail] table { border-collapse: collapse; width: 100%; text-align: left; }
      [data-audit-trail] caption { text-align: left; font-weight: 600; padding: .75rem 0; }
      [data-audit-trail] th, [data-audit-trail] td { border: 1px solid #bdcbd6; padding: .5rem .8rem; vertical-align: top; }
      [data-audit-trail] thead { background: #edf4fa; }
      [data-audit-trail] [data-outcome="deny"] { color: #852c1b; font-weight: 600; }
    </style>
    <h2 id="audit-trail-title">Audit trail</h2>
    <p>Who did what, when, and the outcome, newest first. Entries are references; the trail holds no record contents.</p>
    <label for="audit-patient">Patient</label>
    <select id="audit-patient" data-patient${busy ? ' disabled' : ''}>
      <option value=""${patient === '' ? ' selected' : ''}>All patients</option>
      ${patientsIn(entries)
        .map(
          (id) =>
            `<option value="${escapeHtml(id)}"${id === patient ? ' selected' : ''}>${escapeHtml(id)}</option>`,
        )
        .join('')}
    </select>
    <button id="audit-refresh" type="button" data-refresh${busy ? ' disabled' : ''}>Refresh audit trail</button>
    <p role="status" aria-live="polite">${escapeHtml(message)}</p>
    <div class="audit-rows" role="region" aria-label="Audit entries" tabindex="0">
    <table><caption>${shown.length} of ${entries.length} entries${patient === '' ? '' : ` for ${escapeHtml(patient)}`}</caption>
      <thead><tr><th scope="col">When (UTC)</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">About</th><th scope="col">Patient</th><th scope="col">Outcome</th></tr></thead>
      <tbody>${shown
        .map(
          (entry) =>
            `<tr>${cell(entry.when)}${cell(entry.who)}${cell(entry.what)}${cell(entry.about)}${cell(entry.patient)}<td data-outcome="${escapeHtml(entry.outcome)}">${escapeHtml(entry.outcome)}</td></tr>`,
        )
        .join('')}</tbody></table></div>
    </section>`;
}

/** Mount the audit page. `load` reads the administrator's audit endpoint. */
export function mountAuditTrail(
  host: HTMLElement,
  load: () => Promise<AuditTrailEntry[]>,
): { readonly refresh: () => Promise<void> } {
  let entries: AuditTrailEntry[] = [];
  let patient = '';
  let busy = false;
  let message = 'Loading the audit trail.';

  function render(focusId?: string): void {
    host.innerHTML = renderAuditTrail(entries, patient, message, busy);
    if (focusId !== undefined) host.ownerDocument.getElementById(focusId)?.focus();
  }

  async function refresh(): Promise<void> {
    if (busy) return;
    busy = true;
    message = 'Loading the audit trail.';
    render();
    try {
      entries = await load();
      // A patient no longer in the trail would leave an empty table with no way to see why.
      if (!patientsIn(entries).includes(patient)) patient = '';
      message = 'Audit trail loaded.';
    } catch {
      message = 'The audit trail could not be loaded. The rows shown are the last ones read.';
    } finally {
      busy = false;
      render('audit-refresh');
    }
  }

  host.addEventListener('change', (event) => {
    const select = event.target as HTMLSelectElement | null;
    if (busy || select?.dataset?.['patient'] === undefined) return;
    patient = select.value;
    message = 'Audit trail filtered.';
    render('audit-patient');
  });
  host.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.dataset?.['refresh'] !== undefined) void refresh();
  });
  render();
  return { refresh };
}

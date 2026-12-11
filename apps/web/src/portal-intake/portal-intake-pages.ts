// Server-rendered member pages: plain HTML forms, no script. Every value is escaped here.

export interface MemberIntakeRow {
  readonly intakeRef: string;
  readonly status: 'submitted' | 'urgent-review' | 'abandoned';
  readonly submittedAt: string;
  /** Status of the front desk's work item for this intake, when one is readable. */
  readonly frontDesk: string | null;
}

/** One booked appointment of the signed-in member that has not ended yet. */
export interface MemberAppointmentRow {
  readonly appointmentId: string;
  readonly providerId: string;
  /** Practice day `YYYY-MM-DD` and start `HH:MM`, in UTC as the schedule keeps them. */
  readonly date: string;
  readonly time: string;
}

export interface MemberHomeView {
  readonly tenantId: string;
  readonly personId: string;
  readonly intakes: readonly MemberIntakeRow[];
  readonly appointments: readonly MemberAppointmentRow[];
  /** Fresh server-made id, so a repeated POST of the same form is the same intake. */
  readonly requestId: string;
  readonly notice?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const style =
  '<style>body{font-family:system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;' +
  'color:#1a1a1a;background:#fff;line-height:1.5}label{display:block;margin-top:1rem}' +
  'input[type=email],select,textarea{display:block;width:100%;padding:.5rem;font:inherit;' +
  'border:1px solid #595959;border-radius:.25rem}button{margin-top:1rem;padding:.6rem 1.2rem;' +
  'font:inherit;color:#fff;background:#0b5394;border:0;border-radius:.25rem}' +
  ':focus-visible{outline:3px solid #b45f06;outline-offset:2px}' +
  'table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.4rem;' +
  'border-bottom:1px solid #595959}[role=alert]{padding:.6rem;border:2px solid #990000}</style>';

function page(title: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
    escapeHtml(title) +
    '</title>' +
    style +
    '</head><body><header><a href="#main-content">Skip to content</a></header>' +
    '<main id="main-content" tabindex="-1"><h1>' +
    escapeHtml(title) +
    '</h1>' +
    body +
    '</main></body></html>'
  );
}

export function renderMemberSignInPage(notice?: string): string {
  return page(
    'Member portal sign-in',
    (notice ? '<p role="alert">' + escapeHtml(notice) + '</p>' : '') +
      '<p>Synthetic demonstration. Signing in opens the one made-up member enrolled for this practice.</p>' +
      '<form method="post" action="/member/session"><button type="submit">Sign in as the synthetic member</button></form>',
  );
}

/** A short page for an outcome that is not the member's intake page (refusal, bad input). */
export function renderMemberMessagePage(title: string, message: string): string {
  return page(
    title,
    '<p role="alert">' +
      escapeHtml(message) +
      '</p><p><a href="/member/intake">Return to your intake page</a></p>',
  );
}

const statusText: Readonly<Record<MemberIntakeRow['status'], string>> = {
  submitted: 'Received, waiting for the front desk',
  'urgent-review': 'Received, marked urgent for review',
  abandoned: 'Closed',
};

export function renderMemberHomePage(view: MemberHomeView): string {
  const rows = view.intakes
    .map(
      (row) =>
        '<tr><th scope="row"><a href="/member/intake?patient=' +
        encodeURIComponent(view.personId) +
        '&amp;intake=' +
        encodeURIComponent(row.intakeRef) +
        '">' +
        escapeHtml(row.intakeRef) +
        '</a></th><td>' +
        escapeHtml(row.submittedAt) +
        '</td><td>' +
        escapeHtml(statusText[row.status]) +
        (row.frontDesk ? ' (front desk task: ' + escapeHtml(row.frontDesk) + ')' : '') +
        '</td></tr>',
    )
    .join('');
  // A list, not a table: the page keeps one table (the intakes).
  const appointments = view.appointments
    .map(
      (row) =>
        '<li>' +
        escapeHtml(row.date) +
        ' at ' +
        escapeHtml(row.time) +
        ' with ' +
        escapeHtml(row.providerId) +
        '</li>',
    )
    .join('');
  return page(
    'Your intake',
    '<p>Signed in as <strong>' +
      escapeHtml(view.personId) +
      '</strong> at <strong>' +
      escapeHtml(view.tenantId) +
      '</strong>. Synthetic data only.</p>' +
      (view.notice ? '<p role="alert">' + escapeHtml(view.notice) + '</p>' : '') +
      '<section aria-labelledby="appointments-title"><h2 id="appointments-title">Your upcoming appointments</h2>' +
      (appointments
        ? '<ul>' + appointments + '</ul>'
        : '<p>You have no upcoming appointments.</p>') +
      '</section><section aria-labelledby="status-title"><h2 id="status-title">Your intakes and their status</h2>' +
      (rows
        ? '<table><thead><tr><th scope="col">Intake</th><th scope="col">Sent</th>' +
          '<th scope="col">Status</th></tr></thead><tbody>' +
          rows +
          '</tbody></table>'
        : '<p>You have not sent an intake yet.</p>') +
      '</section><section aria-labelledby="form-title"><h2 id="form-title">Send a new intake</h2>' +
      '<form method="post" action="/member/intake"><input type="hidden" name="requestId" value="' +
      escapeHtml(view.requestId) +
      '"><label for="contact-email">Contact email</label>' +
      '<input id="contact-email" name="contactEmail" type="email" required maxlength="200" autocomplete="email">' +
      '<label for="urgency">How urgent is this?</label><select id="urgency" name="urgency">' +
      '<option value="routine">Routine</option><option value="emergency">Urgent</option></select>' +
      '<label for="health-goal">Health goal (optional)</label>' +
      '<textarea id="health-goal" name="healthGoal" maxlength="500" rows="3"></textarea>' +
      '<label for="consent"><input id="consent" name="consent" type="checkbox" value="yes"> ' +
      'I consent to this practice collecting these answers for my intake.</label>' +
      '<button type="submit">Send intake</button></form></section>',
  );
}

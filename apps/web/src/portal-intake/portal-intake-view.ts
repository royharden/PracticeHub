import type { AuthSession } from '@practicehub/identity';
import { capabilityRegistryV1, type CapabilityGrant } from '@practicehub/platform-core';
import type { PortalViewRequestV1 } from '../../../../modules/portal-intake/src/accessibility-types.js';
import { renderIntakeViewCommand } from '../../../../modules/portal-intake/src/commands/render-intake-view.command.js';
import type { TrustedPortalAuthorizationAdapter } from '../../../../modules/portal-intake/src/proxy-intake-view.js';

interface SyntheticPortalBinding {
  readonly session: AuthSession;
  readonly request: PortalViewRequestV1;
  readonly grants: readonly CapabilityGrant[];
  readonly trustedAuthorization: TrustedPortalAuthorizationAdapter;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Server-side page consumer. The route supplies a fresh authenticated binding on
// each call. Request parameters can select a page but cannot supply authority.
export async function renderSyntheticPortalPage(
  selection: { readonly intakeRef: string; readonly patientRef: string },
  resolveCurrentBinding: () => Promise<SyntheticPortalBinding | null>,
): Promise<string | null> {
  const binding = await resolveCurrentBinding();
  if (!binding) return null;
  const { session, request, grants, trustedAuthorization } = binding;
  const { actor, tenantId, subjectPersonId } = request.authorization;
  if (
    session.synthetic !== true ||
    session.status !== 'active' ||
    session.principal !== 'portal' ||
    !request.synthetic ||
    request.operation !== 'render' ||
    session.tenantId !== tenantId ||
    (actor.kind !== 'patient' && actor.kind !== 'proxy') ||
    actor.personId !== session.personId ||
    (actor.kind === 'patient' && session.personId !== subjectPersonId) ||
    selection.patientRef !== subjectPersonId ||
    selection.intakeRef !== request.intakeRef
  )
    return null;

  const page = await renderIntakeViewCommand.invoke(
    capabilityRegistryV1,
    grants,
    { tenantId, scope: {} },
    { trustedAuthorization, request },
  ).result;
  const fields = page.fields.filter((field) => field.visible);
  if (fields.length === 0) return null;
  const list = fields
    .map((field) => '<li>' + escapeHtml(field.fieldKey.replaceAll('-', ' ')) + '</li>')
    .join('');
  const title = escapeHtml(page.heading);
  const content = page.errorSummary
    ? '<p role="alert">' + escapeHtml(page.errorSummary) + '</p>'
    : '<ul>' + list + '</ul>';
  return (
    '<!doctype html><html lang="' +
    escapeHtml(page.documentLanguage) +
    '" dir="' +
    page.direction +
    '"><head><meta charset="utf-8"><title lang="en">' +
    title +
    '</title></head><body lang="en">' +
    '<header><a href="#main-content">Skip to intake</a></header><main id="main-content" tabindex="-1"' +
    (page.largePrint ? ' style="font-size:1.25rem"' : '') +
    '><h1>' +
    title +
    '</h1>' +
    content +
    '<p role="status">' +
    escapeHtml(page.liveRegion) +
    '</p></main></body></html>'
  );
}

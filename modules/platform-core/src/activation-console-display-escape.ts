/**
 * Pure encoding of activation display text, in the mounted view's replacement order.
 * This does not parse HTML, assemble a document, or call a port.
 * A returned string is escaped text, not a rendered node.
 * FWD: the later renderer binding.
 */

export type ActivationConsoleDisplayEscapeV1 =
  | { readonly status: 'escaped'; readonly text: string }
  | { readonly status: 'refused'; readonly code: 'invalid-text' };

export type ActivationConsoleDisplayListEscapeV1 =
  | { readonly status: 'items'; readonly items: readonly string[] }
  | { readonly status: 'empty'; readonly text: string }
  | { readonly status: 'refused'; readonly code: 'invalid-text' };

const invalidText: { readonly status: 'refused'; readonly code: 'invalid-text' } = Object.freeze({
  status: 'refused',
  code: 'invalid-text',
});

/** Ampersand first, so an already escaped entity is escaped again and not treated as HTML. */
function escapeText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function escapeActivationConsoleDisplayTextV1(
  value: unknown,
): ActivationConsoleDisplayEscapeV1 {
  if (typeof value !== 'string') return invalidText;
  return { status: 'escaped', text: escapeText(value) };
}

export function escapeActivationConsoleDisplayListV1(
  values: unknown,
  emptyLabel: unknown,
): ActivationConsoleDisplayListEscapeV1 {
  if (!Array.isArray(values)) return invalidText;
  if (values.some((entry) => typeof entry !== 'string')) return invalidText;
  if (values.length === 0) {
    if (typeof emptyLabel !== 'string') return invalidText;
    return { status: 'empty', text: escapeText(emptyLabel) };
  }
  return { status: 'items', items: values.map((entry) => escapeText(entry)) };
}

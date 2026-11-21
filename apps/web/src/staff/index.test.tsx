import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { observableAttributeNames } from '../../../../modules/documents/src/document.js';
import { StaffApp } from './index.js';
import { syntheticDocumentText } from './intake-recovery.js';

afterEach(() => vi.unstubAllGlobals());

// what_bug_this_catches: the default text named no attribute, so filing the unchanged form was
// refused by the quarantine rule that never fabricates an observed attribute.
it('form default carries attribute markers the filing service detects', () => {
  const observed = observableAttributeNames.filter((name) =>
    syntheticDocumentText.includes(`${name}:`),
  );
  expect(observed).toEqual(['patient-name', 'date-of-birth']);
  const html = renderToStaticMarkup(<StaffApp />);
  expect(html).toContain('patient-name: Synthetic Test Person');
  expect(html).toContain('The document needs a line such as patient-name:');
});

it('initial rendering grants no identity, mutation, document or signature before server session resolution', () => {
  const transport = vi.fn(() => {
    throw new Error('Rendering must not start network operations.');
  });
  vi.stubGlobal('fetch', transport);
  const html = renderToStaticMarkup(<StaffApp />);
  expect(html).toContain('Synthetic · Simulated');
  expect(html).toContain('No connected staff session.');
  expect(html).toContain('<fieldset disabled="">');
  expect(html).not.toContain('Request simulated signature</button>');
  expect(html).not.toContain('filing confirmed');
  expect(html).not.toContain('Recover intake</button>');
  expect(html).toContain('Recovering an uncertain result resends the original details');
  expect(transport).not.toHaveBeenCalled();
});

import { expect, it, vi } from 'vitest';

import { mountActivationConsole } from './index.js';
import type { ActivationConsoleSnapshotV1 } from './index.js';

// Offline seam only: no browser parsing, bubbling, validation, focus layout or accessibility proof.
class Element {
  public constructor(private readonly attributes: readonly string[] = []) {}
  public hasAttribute(name: string): boolean {
    return this.attributes.includes(name);
  }
}
class Form extends Element {
  public readonly dataset: Record<string, string>;
  public constructor(
    public readonly fields: Record<string, string>,
    index = '0',
  ) {
    super();
    this.dataset = { moduleIndex: index };
  }
  public querySelector(): null {
    return null;
  }
}
class Select extends Element {
  public readonly id = 'synthetic-target';
  public constructor(public readonly form: Form | null) {
    super();
  }
}
class TextArea extends Element {
  public constructor(public readonly form: Form | null) {
    super();
  }
}
class Fields {
  private readonly values: Record<string, string>;
  public constructor(form: Form) {
    this.values = { ...form.fields };
  }
  public get(name: string): string | null {
    return this.values[name] ?? null;
  }
}
type Listener = (event: { target: unknown; preventDefault: () => void }) => void;
function harness() {
  const listeners = new Map<string, Listener>();
  const removed: string[] = [];
  let html = '';
  const host = {
    ownerDocument: {
      defaultView: {
        HTMLElement: Element,
        HTMLFormElement: Form,
        HTMLSelectElement: Select,
        HTMLTextAreaElement: TextArea,
        FormData: Fields,
      },
      getElementById: (): null => null,
    },
    get innerHTML(): string {
      return html;
    },
    set innerHTML(value: string) {
      html = value;
    },
    addEventListener: (type: string, listener: Listener): void => {
      listeners.set(type, listener);
    },
    removeEventListener: (type: string, listener: Listener): void => {
      if (listeners.get(type) === listener) {
        removed.push(type);
        listeners.delete(type);
      }
    },
    replaceChildren: (): void => {
      html = '';
    },
  };
  return {
    element: host as unknown as HTMLElement,
    html: (): string => html,
    removed,
    emit: (type: string, target: unknown): void => {
      listeners.get(type)?.({ target, preventDefault: () => undefined });
    },
    // Read a fresh form from mount's rendered values: old forms are detached by innerHTML.
    form: (): Form => {
      const target = /<option value="([^"]*)" selected/u.exec(html)?.[1] ?? '';
      const value = (name: string): string =>
        new RegExp(`<textarea[^>]*name="${name}"[^>]*>([^<]*)</textarea>`, 'u').exec(html)?.[1] ??
        '';
      return new Form({ target, evidence: value('evidence'), approvals: value('approvals') });
    },
  };
}
function snapshot(state = 'inactive'): ActivationConsoleSnapshotV1 {
  return {
    tenantId: 'synthetic-tenant',
    modules: [
      {
        moduleId: 'synthetic-module',
        currentState: state,
        allowedTransitions: ['active', 'review'].map((targetState) => ({
          targetState,
          permitted: true,
          reasons: [],
          requiredEvidence: targetState === 'review' ? ['evidence'] : [],
          requiredApprovals: targetState === 'review' ? ['approval'] : [],
        })),
      },
    ],
  };
}
function setup() {
  const host = harness();
  const requestTransition = vi.fn(async () => ({
    status: 'refused' as const,
    reasons: ['Synthetic refusal.'],
  }));
  const loadSnapshot = vi.fn(async () => snapshot('refreshed'));
  const view = mountActivationConsole(host.element, snapshot(), {
    requestTransition,
    loadSnapshot,
  });
  return { host, requestTransition, loadSnapshot, view };
}
// Drain the bounded async request/load chain without starting a timer or server.
async function settle(): Promise<void> {
  for (let step = 0; step < 8; step++) await Promise.resolve();
}

// what_bug_this_catches: the change listener fails to capture the selected target before replacing the form.
it('captures changed selection, rerenders requirements and submits that target', async () => {
  const { host, requestTransition, view } = setup();
  const form = host.form();
  expect(form.fields['target']).toBe('active');
  form.fields['target'] = 'review';
  host.emit('change', new Select(form));
  expect(host.html()).toMatch(/<option value="review" selected>/u);
  expect(host.html()).toMatch(/name="evidence"[^>]* required>/u);
  expect(host.html()).toMatch(/name="approvals"[^>]* required>/u);
  expect(requestTransition).not.toHaveBeenCalled();
  // Requirements reject an empty submission before any command is sent.
  host.emit('submit', host.form());
  expect(requestTransition).not.toHaveBeenCalled();
  expect(host.html()).toContain('Supply the listed evidence and approval IDs');
  const ready = host.form();
  ready.fields['evidence'] = 'ev-a';
  ready.fields['approvals'] = 'ap-a';
  host.emit('submit', ready);
  await settle();
  expect(requestTransition).toHaveBeenCalledExactlyOnceWith({
    tenantId: 'synthetic-tenant',
    moduleId: 'synthetic-module',
    targetState: 'review',
    evidenceIds: ['ev-a'],
    approvalIds: ['ap-a'],
  });
  expect(host.html()).toContain('Request refused. Synthetic refusal.');
  view.destroy();
});

// what_bug_this_catches: input edits disappear across a refresh/render before submission.
it('preserves evidence and approval input through refresh and sends normalized IDs', async () => {
  const { host, requestTransition, loadSnapshot, view } = setup();
  const evidence = host.form();
  evidence.fields['evidence'] = ' ev-a,ev-a, ev-b ';
  host.emit('input', new TextArea(evidence));
  host.emit('click', new Element(['data-refresh']));
  await settle();
  expect(host.form().fields['evidence']).toBe(' ev-a,ev-a, ev-b ');
  const approval = host.form();
  approval.fields['approvals'] = ' ap-a, ap-a,ap-b ';
  host.emit('input', new TextArea(approval));
  host.emit('click', new Element(['data-refresh']));
  await settle();
  expect(host.form().fields['approvals']).toBe(' ap-a, ap-a,ap-b ');
  expect(requestTransition).not.toHaveBeenCalled();
  expect(loadSnapshot).toHaveBeenCalledTimes(2);
  host.emit('submit', host.form());
  await settle();
  expect(requestTransition).toHaveBeenCalledExactlyOnceWith({
    tenantId: 'synthetic-tenant',
    moduleId: 'synthetic-module',
    targetState: 'active',
    evidenceIds: ['ev-a', 'ev-b'],
    approvalIds: ['ap-a', 'ap-b'],
  });
  view.destroy();
});

// what_bug_this_catches: unrelated clicks trigger refresh or the refresh control never reaches the port/render.
it('refreshes only for an element carrying the refresh attribute', async () => {
  const { host, requestTransition, loadSnapshot, view } = setup();
  for (const target of [null, {}, new Element(), { hasAttribute: () => true }]) {
    host.emit('click', target);
  }
  expect(loadSnapshot).not.toHaveBeenCalled();
  expect(host.html()).toContain('>inactive</td>');
  host.emit('click', new Element(['data-refresh']));
  expect(host.html()).toContain('Refreshing activation snapshot…');
  await settle();
  expect(loadSnapshot).toHaveBeenCalledExactlyOnceWith('synthetic-tenant');
  expect(host.html()).toContain('>refreshed</td>');
  expect(host.html()).toContain('Activation snapshot refreshed.');
  expect(requestTransition).not.toHaveBeenCalled();
  view.destroy();
});

// what_bug_this_catches: wrong control types, detached controls or unknown module indexes corrupt drafts/dispatch.
it('ignores unrelated and detached change/input/submit targets without commands or draft changes', async () => {
  const { host, requestTransition, loadSnapshot, view } = setup();
  const before = host.html();
  const invalid = new Form({ target: 'review', evidence: 'wrong', approvals: 'wrong' }, '99');
  for (const target of [
    null,
    {},
    new Element(),
    new TextArea(host.form()),
    new Select(null),
    new Select(invalid),
  ]) {
    host.emit('change', target);
  }
  for (const target of [
    null,
    {},
    new Element(),
    new Select(host.form()),
    new TextArea(null),
    new TextArea(invalid),
  ]) {
    host.emit('input', target);
  }
  host.emit('submit', new Element());
  host.emit('submit', invalid);
  await settle();
  expect(host.html()).toBe(before);
  expect(requestTransition).not.toHaveBeenCalled();
  expect(loadSnapshot).not.toHaveBeenCalled();
  host.emit('click', new Element(['data-refresh']));
  await settle();
  expect(host.form().fields).toEqual({ target: 'active', evidence: '', approvals: '' });
  view.destroy();
});

// what_bug_this_catches: destroy leaves captured listeners attached, allowing later event work or renders.
it('removes the exact registered listeners and makes subsequent events inert', async () => {
  const { host, requestTransition, loadSnapshot, view } = setup();
  const form = host.form();
  view.destroy();
  expect(host.removed.sort()).toEqual(['change', 'click', 'input', 'submit']);
  host.emit('change', new Select(form));
  host.emit('input', new TextArea(form));
  host.emit('click', new Element(['data-refresh']));
  host.emit('submit', form);
  await settle();
  expect(requestTransition).not.toHaveBeenCalled();
  expect(loadSnapshot).not.toHaveBeenCalled();
  expect(host.html()).toBe('');
});

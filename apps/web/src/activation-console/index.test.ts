import { afterEach, expect, it, vi } from 'vitest';

import type {
  ActivationConsolePortV1,
  ActivationConsoleSnapshotV1,
  ActivationTransitionRequestV1,
  ActivationTransitionResultV1,
} from './index.js';
import { mountActivationConsole } from './index.js';

// Minimal offline fake DOM: only what mountActivationConsole touches. No jsdom/happy-dom is installed.
class FakeElement {
  public hasAttribute(): boolean {
    return false;
  }
}
class FakeSelect extends FakeElement {
  public constructor(public readonly id: string) {
    super();
  }
}
class FakeTextArea extends FakeElement {}
class FakeForm extends FakeElement {
  public readonly dataset: Record<string, string>;
  public constructor(
    moduleIndex: number,
    public readonly fields: Record<string, string>,
  ) {
    super();
    this.dataset = { moduleIndex: String(moduleIndex) };
  }
  public querySelector(selector: string): FakeSelect | null {
    return selector === 'select'
      ? new FakeSelect(`fake-select-${this.dataset['moduleIndex']}`)
      : null;
  }
}
class FakeFormData {
  private readonly fields: Record<string, string>;
  public constructor(form: FakeForm) {
    this.fields = form.fields;
  }
  public get(name: string): string | null {
    return this.fields[name] ?? null;
  }
}

type Listener = (event: unknown) => void;

function fakeHost() {
  const listeners = new Map<string, Listener>();
  const renders: string[] = [];
  let html = '';
  const host = {
    ownerDocument: {
      defaultView: {
        FormData: FakeFormData,
        HTMLFormElement: FakeForm,
        HTMLSelectElement: FakeSelect,
        HTMLTextAreaElement: FakeTextArea,
        HTMLElement: FakeElement,
      },
      getElementById: (): null => null,
    },
    get innerHTML(): string {
      return html;
    },
    set innerHTML(value: string) {
      html = value;
      renders.push(value);
    },
    addEventListener: (type: string, listener: Listener): void => {
      listeners.set(type, listener);
    },
    removeEventListener: (type: string, listener: Listener): void => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
    replaceChildren: (): void => {
      html = '';
    },
  };
  return {
    element: host as unknown as HTMLElement,
    renders,
    html: (): string => html,
    listenerCount: (): number => listeners.size,
    /** Calls the captured submit listener the way the browser would for a form submit. */
    submit: (
      fields: Record<string, string> = { target: 'active', evidence: '', approvals: '' },
    ) => {
      const listener = listeners.get('submit');
      if (listener === undefined) throw new Error('No submit listener captured.');
      listener({ preventDefault: () => undefined, target: new FakeForm(0, fields) });
    },
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Port whose every call returns a fresh manually controlled promise, recorded in call order. */
function deferredPort() {
  const loads: { tenantId: string; result: Deferred<ActivationConsoleSnapshotV1> }[] = [];
  const transitions: {
    request: ActivationTransitionRequestV1;
    result: Deferred<ActivationTransitionResultV1>;
  }[] = [];
  const port: ActivationConsolePortV1 = {
    loadSnapshot: (tenantId) => {
      const result = deferred<ActivationConsoleSnapshotV1>();
      loads.push({ tenantId, result });
      return result.promise;
    },
    requestTransition: (request) => {
      const result = deferred<ActivationTransitionResultV1>();
      transitions.push({ request, result });
      return result.promise;
    },
  };
  return { port, loads, transitions };
}

function snapshot(currentState: string, tenantId = 'tenant-a'): ActivationConsoleSnapshotV1 {
  return {
    tenantId,
    modules: [
      {
        moduleId: 'module-a',
        currentState,
        allowedTransitions: [
          {
            targetState: 'active',
            permitted: true,
            reasons: [],
            requiredApprovals: [],
            requiredEvidence: [],
          },
        ],
      },
    ],
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const statusOf = (html: string): string | undefined =>
  /<div role="status"[^>]*>([^<]*)<\/div>/u.exec(html)?.[1];
const stateOf = (html: string): string | undefined =>
  /<td data-current-state>([^<]*)<\/td>/u.exec(html)?.[1];
// Match the rendered alert element, not the `[role="alert"]` CSS selector in the inline style.
const hasAlert = (html: string): boolean => html.includes('<p role="alert">');
const ACCEPTED_SUCCESS = 'Request accepted; the refreshed snapshot is displayed.';

afterEach(() => vi.restoreAllMocks());

// what_bug_this_catches: overlapping refreshes issued a second read whose stale completion could overwrite newer state.
it('single-flights overlapping refreshes and displays the first completion', async () => {
  const host = fakeHost();
  const { port, loads, transitions } = deferredPort();
  const view = mountActivationConsole(host.element, snapshot('inactive'), port);
  const first = view.refresh();
  expect(statusOf(host.html())).toBe('Refreshing activation snapshot…');
  const second = view.refresh();
  // Assert before awaiting: a non-single-flight refresh would issue (and wait on) a second read.
  expect(loads).toHaveLength(1);
  await second;
  expect(loads[0]?.tenantId).toBe('tenant-a');
  loads[0]?.result.resolve(snapshot('active'));
  await first;
  expect(loads).toHaveLength(1);
  expect(transitions).toHaveLength(0);
  expect(stateOf(host.html())).toBe('active');
  expect(statusOf(host.html())).toBe('Activation snapshot refreshed.');
  expect(hasAlert(host.html())).toBe(false);
});

// what_bug_this_catches: a submit during a pending refresh sent a request built from a snapshot about to be replaced.
it('ignores a submit while a refresh is pending', async () => {
  const host = fakeHost();
  const { port, loads, transitions } = deferredPort();
  const view = mountActivationConsole(host.element, snapshot('inactive'), port);
  const pending = view.refresh();
  const rendersBefore = host.renders.length;
  host.submit();
  await flush();
  expect(transitions).toHaveLength(0);
  expect(host.renders.length).toBe(rendersBefore);
  expect(statusOf(host.html())).toBe('Refreshing activation snapshot…');
  loads[0]?.result.resolve(snapshot('active'));
  await pending;
  expect(transitions).toHaveLength(0);
  expect(stateOf(host.html())).toBe('active');
  // After the refresh settles the same submit is accepted for dispatch exactly once.
  host.submit();
  await flush();
  expect(transitions).toHaveLength(1);
  expect(transitions[0]?.request).toEqual({
    tenantId: 'tenant-a',
    moduleId: 'module-a',
    targetState: 'active',
    evidenceIds: [],
    approvalIds: [],
  });
});

// what_bug_this_catches: a completion after destroy() kept working (port reads/renders) on an unmounted console.
it('does no port call or render after destroy while the transition is pending', async () => {
  const host = fakeHost();
  const { port, loads, transitions } = deferredPort();
  const view = mountActivationConsole(host.element, snapshot('inactive'), port);
  host.submit();
  await flush();
  expect(transitions).toHaveLength(1);
  view.destroy();
  expect(host.html()).toBe('');
  expect(host.listenerCount()).toBe(0);
  const rendersAtDestroy = host.renders.length;
  transitions[0]?.result.resolve({ status: 'accepted', reasons: [] });
  await flush();
  expect(loads).toHaveLength(0);
  expect(host.renders.length).toBe(rendersAtDestroy);
  expect(host.html()).toBe('');
});

// what_bug_this_catches: an accepted request's refresh completing after destroy() rendered stale success.
it('renders nothing when the post-accept refresh resolves after destroy', async () => {
  const host = fakeHost();
  const { port, loads, transitions } = deferredPort();
  const view = mountActivationConsole(host.element, snapshot('inactive'), port);
  host.submit();
  await flush();
  transitions[0]?.result.resolve({ status: 'accepted', reasons: [] });
  await flush();
  expect(loads).toHaveLength(1);
  expect(statusOf(host.html())).toBe('Request accepted. Refreshing the authoritative snapshot…');
  expect(stateOf(host.html())).toBe('inactive');
  view.destroy();
  const rendersAtDestroy = host.renders.length;
  loads[0]?.result.resolve(snapshot('active'));
  await flush();
  expect(host.renders.length).toBe(rendersAtDestroy);
  expect(host.html()).toBe('');
  expect(host.renders.some((html) => html.includes(ACCEPTED_SUCCESS))).toBe(false);
  // Refresh after destroy is inert as well.
  await view.refresh();
  expect(loads).toHaveLength(1);
  expect(host.renders.length).toBe(rendersAtDestroy);
});

// what_bug_this_catches: accepted + failed refresh claimed the refreshed snapshot or allowed another request.
it('reports accepted-but-refresh-failed, keeps states and blocks submits until a good refresh', async () => {
  const host = fakeHost();
  const { port, loads, transitions } = deferredPort();
  const view = mountActivationConsole(host.element, snapshot('inactive'), port);
  host.submit();
  await flush();
  transitions[0]?.result.resolve({ status: 'accepted', reasons: ['Queued for review.'] });
  await flush();
  loads[0]?.result.reject(new TypeError('Failed to fetch'));
  await flush();
  expect(statusOf(host.html())).toBe(
    'Request accepted, but snapshot refresh failed. Displayed states are unchanged; refresh before another request.',
  );
  expect(hasAlert(host.html())).toBe(true);
  expect(stateOf(host.html())).toBe('inactive');
  expect(host.renders.some((html) => html.includes(ACCEPTED_SUCCESS))).toBe(false);
  expect(host.html()).toMatch(/<button type="submit" disabled>/u);

  host.submit();
  await flush();
  expect(transitions).toHaveLength(1);
  expect(statusOf(host.html())).toBe('Refresh the activation snapshot before another request.');

  const failedAgain = view.refresh();
  loads[1]?.result.reject(new Error('still down'));
  await failedAgain;
  host.submit();
  await flush();
  expect(transitions).toHaveLength(1);
  expect(stateOf(host.html())).toBe('inactive');

  const good = view.refresh();
  loads[2]?.result.resolve(snapshot('active'));
  await good;
  expect(stateOf(host.html())).toBe('active');
  expect(statusOf(host.html())).toBe('Activation snapshot refreshed.');
  host.submit();
  await flush();
  expect(transitions).toHaveLength(2);
});

// what_bug_this_catches: a refresh answered with another tenant's snapshot replaced the mounted tenant's states.
it.each([
  ['explicit refresh', false],
  ['post-accept refresh', true],
] as const)(
  'rejects another tenant in the %s and keeps the old state',
  async (_name, viaAccept) => {
    const host = fakeHost();
    const { port, loads, transitions } = deferredPort();
    const view = mountActivationConsole(host.element, snapshot('inactive'), port);
    let settled: Promise<void>;
    if (viaAccept) {
      host.submit();
      await flush();
      transitions[0]?.result.resolve({ status: 'accepted', reasons: [] });
      await flush();
      settled = flush();
    } else {
      settled = view.refresh();
    }
    loads[0]?.result.resolve(snapshot('active', 'tenant-b'));
    await settled;
    await flush();
    expect(stateOf(host.html())).toBe('inactive');
    expect(host.html()).toContain('Tenant: tenant-a');
    expect(host.html()).not.toContain('tenant-b');
    expect(hasAlert(host.html())).toBe(true);
    expect(statusOf(host.html())).toBe(
      viaAccept
        ? 'Request accepted, but snapshot refresh failed. Displayed states are unchanged; refresh before another request.'
        : 'Snapshot refresh failed. Displayed states are unchanged; refresh before another request.',
    );
    expect(host.renders.some((html) => html.includes(ACCEPTED_SUCCESS))).toBe(false);
    host.submit();
    await flush();
    expect(transitions).toHaveLength(viaAccept ? 1 : 0);
  },
);

// what_bug_this_catches: pending or malformed transition responses showed success or allowed an unrefreshed retry.
it.each([
  ['pending', { status: 'pending', reasons: ['Awaiting approver.'] }],
  ['unknown status', { status: 'activated', reasons: [] }],
  ['accepted without reasons', { status: 'accepted' }],
  ['accepted with non-string reasons', { status: 'accepted', reasons: [7] }],
  ['null', null],
  ['array', []],
] as const)(
  'shows no success for a %s transition response and requires a refresh',
  async (name, response) => {
    const host = fakeHost();
    const { port, loads, transitions } = deferredPort();
    const view = mountActivationConsole(host.element, snapshot('inactive'), port);
    host.submit();
    await flush();
    transitions[0]?.result.resolve(response as unknown as ActivationTransitionResultV1);
    await flush();
    expect(loads).toHaveLength(0);
    expect(stateOf(host.html())).toBe('inactive');
    expect(host.renders.some((html) => html.includes('Request accepted'))).toBe(false);
    expect(statusOf(host.html())).toBe(
      name === 'pending'
        ? 'Request pending. Awaiting approver. Displayed states are unchanged.'
        : 'Transition request failed; its outcome is unknown. Displayed states are unchanged. Refresh before another request.',
    );
    expect(host.html()).toMatch(/<button type="submit" disabled>/u);
    host.submit();
    await flush();
    expect(transitions).toHaveLength(1);
    expect(statusOf(host.html())).toBe('Refresh the activation snapshot before another request.');
    const good = view.refresh();
    loads[0]?.result.resolve(snapshot('inactive'));
    await good;
    host.submit();
    await flush();
    expect(transitions).toHaveLength(2);
  },
);

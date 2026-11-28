import { expect, it } from 'vitest';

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
  const events: string[] = [];
  const loads: { tenantId: string; result: Deferred<ActivationConsoleSnapshotV1> }[] = [];
  const transitions: {
    request: ActivationTransitionRequestV1;
    result: Deferred<ActivationTransitionResultV1>;
  }[] = [];
  const port: ActivationConsolePortV1 = {
    loadSnapshot: (tenantId) => {
      events.push('load');
      const result = deferred<ActivationConsoleSnapshotV1>();
      loads.push({ tenantId, result });
      return result.promise;
    },
    requestTransition: (request) => {
      events.push('transition');
      const result = deferred<ActivationTransitionResultV1>();
      transitions.push({ request, result });
      return result.promise;
    },
  };
  return { port, loads, transitions, events };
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

// Advance promise continuations without wall-clock delays or automatic port settlement.
async function settleContinuations(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
}
const statusOf = (html: string): string | undefined =>
  /<div role="status"[^>]*>([^<]*)<\/div>/u.exec(html)?.[1];
const stateOf = (html: string): string | undefined =>
  /<td data-current-state>([^<]*)<\/td>/u.exec(html)?.[1];
const SUCCESS = 'Request accepted; the refreshed snapshot is displayed. Recorded.';

// what_bug_this_catches: accepted requests announced success or optimistically displayed the
// requested target before the authoritative load completed, or loaded before acceptance.
it('waits for transition acceptance then authoritative load before displaying state and success', async () => {
  const host = fakeHost();
  const { port, transitions, loads, events } = deferredPort();
  const view = mountActivationConsole(host.element, snapshot('inactive'), port);
  try {
    expect(events).toEqual([]);
    host.submit();
    await settleContinuations();
    expect(events).toEqual(['transition']);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]?.request).toEqual({
      tenantId: 'tenant-a',
      moduleId: 'module-a',
      targetState: 'active',
      evidenceIds: [],
      approvalIds: [],
    });
    expect(loads).toHaveLength(0);
    expect(statusOf(host.html())).toBe(
      'Transition request in progress. Displayed states are unchanged.',
    );
    expect(stateOf(host.html())).toBe('inactive');
    expect(host.html()).toContain('aria-busy="true"');

    const transition = transitions[0];
    if (transition === undefined) throw new Error('Expected transition call');
    events.push('resolve accepted');
    transition.result.resolve({ status: 'accepted', reasons: ['Recorded.'] });
    await settleContinuations();
    expect(events).toEqual(['transition', 'resolve accepted', 'load']);
    expect(loads).toHaveLength(1);
    expect(loads[0]?.tenantId).toBe('tenant-a');
    expect(statusOf(host.html())).toBe('Request accepted. Refreshing the authoritative snapshot…');
    expect(stateOf(host.html())).toBe('inactive');
    expect(host.html()).toContain('aria-busy="true"');
    expect(
      host.renders.some((html) => statusOf(html)?.includes('the refreshed snapshot is displayed.')),
    ).toBe(false);
    const rendersWhilePending = host.renders.length;
    await settleContinuations();
    expect(host.renders).toHaveLength(rendersWhilePending);
    expect(events).toEqual(['transition', 'resolve accepted', 'load']);

    const load = loads[0];
    if (load === undefined) throw new Error('Expected authoritative load');
    events.push('resolve load');
    // Deliberately differs from requested target: the display must use the load, not the request.
    load.result.resolve(snapshot('authoritative-review'));
    await settleContinuations();
    expect(events).toEqual(['transition', 'resolve accepted', 'load', 'resolve load']);
    expect(transitions).toHaveLength(1);
    expect(loads).toHaveLength(1);
    expect(stateOf(host.html())).toBe('authoritative-review');
    expect(statusOf(host.html())).toBe(SUCCESS);
    expect(host.html()).toContain('aria-busy="false"');
    expect(host.html()).not.toContain('<p role="alert">');
    expect(host.renders.filter((html) => statusOf(html) === SUCCESS)).toHaveLength(1);
    expect(host.renders.every((html) => stateOf(html) !== 'active')).toBe(true);
    expect(host.renders.filter((html) => stateOf(html) === 'authoritative-review')).toHaveLength(1);
  } finally {
    view.destroy();
  }
});

// what_bug_this_catches: the accepted-refresh path ran for nonaccepted results and emitted success.
// These controls exercise only the new ordering boundary, not retry/guard behavior.
it.each(['refused', 'pending'] as const)(
  'does not enter the accepted-load sequence for %s',
  async (status) => {
    const host = fakeHost();
    const { port, transitions, loads, events } = deferredPort();
    const view = mountActivationConsole(host.element, snapshot('inactive'), port);
    try {
      host.submit();
      await settleContinuations();
      expect(events).toEqual(['transition']);
      const transition = transitions[0];
      if (transition === undefined) throw new Error('Expected transition call');
      transition.result.resolve({ status, reasons: [] });
      await settleContinuations();
      expect(events).toEqual(['transition']);
      expect(loads).toHaveLength(0);
      expect(stateOf(host.html())).toBe('inactive');
      expect(statusOf(host.html())).toBe(`Request ${status}. Displayed states are unchanged.`);
      expect(host.renders.some((html) => statusOf(html)?.includes('Request accepted'))).toBe(false);
      expect(host.html()).toContain('aria-busy="false"');
    } finally {
      view.destroy();
    }
  },
);

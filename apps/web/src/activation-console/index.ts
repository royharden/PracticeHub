/// <reference lib="dom" />

/** WP-077 view seam. A snapshot describes choices; it grants no authority. */
export interface ActivationConsoleSnapshotV1 {
  readonly tenantId: string;
  readonly modules: readonly {
    readonly moduleId: string;
    readonly currentState: string;
    readonly allowedTransitions: readonly {
      readonly targetState: string;
      readonly permitted: boolean;
      readonly reasons: readonly string[];
      readonly requiredApprovals: readonly string[];
      readonly requiredEvidence: readonly string[];
    }[];
  }[];
}

export interface ActivationTransitionRequestV1 {
  readonly tenantId: string;
  readonly moduleId: string;
  readonly targetState: string;
  readonly evidenceIds: readonly string[];
  readonly approvalIds: readonly string[];
}

export interface ActivationTransitionResultV1 {
  readonly status: 'accepted' | 'refused' | 'pending';
  readonly reasons: readonly string[];
}

export interface ActivationConsolePortV1 {
  requestTransition(request: ActivationTransitionRequestV1): Promise<ActivationTransitionResultV1>;
  /** Refresh transport is provisional until the read-model reconciliation. */
  loadSnapshot(tenantId: string): Promise<ActivationConsoleSnapshotV1>;
}

type Module = ActivationConsoleSnapshotV1['modules'][number];
type Transition = Module['allowedTransitions'][number];
interface Draft {
  target: string;
  evidence: string;
  approvals: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function list(values: readonly string[], empty: string): string {
  return values.length === 0
    ? `<p>${escapeHtml(empty)}</p>`
    : `<ul>${values.map((value) => `<li>${escapeHtml(value)}</li>`).join('')}</ul>`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}

/** Copy and validate data at the display boundary; never accept another tenant's refresh. */
function snapshotCopy(value: unknown, tenantId?: string): ActivationConsoleSnapshotV1 {
  if (
    !isRecord(value) ||
    typeof value['tenantId'] !== 'string' ||
    value['tenantId'].trim() === '' ||
    (tenantId !== undefined && value['tenantId'] !== tenantId) ||
    !Array.isArray(value['modules'])
  ) {
    throw new Error('Invalid or mismatched activation snapshot.');
  }
  const seenModules = new Set<string>();
  const modules = value['modules'].map((module: unknown): Module => {
    if (
      !isRecord(module) ||
      typeof module['moduleId'] !== 'string' ||
      module['moduleId'].trim() === '' ||
      seenModules.has(module['moduleId']) ||
      typeof module['currentState'] !== 'string' ||
      !Array.isArray(module['allowedTransitions'])
    ) {
      throw new Error('Invalid or ambiguous activation module.');
    }
    seenModules.add(module['moduleId']);
    const seenTargets = new Set<string>();
    const allowedTransitions = module['allowedTransitions'].map((entry: unknown): Transition => {
      if (
        !isRecord(entry) ||
        typeof entry['targetState'] !== 'string' ||
        entry['targetState'].trim() === '' ||
        seenTargets.has(entry['targetState']) ||
        typeof entry['permitted'] !== 'boolean' ||
        !strings(entry['reasons']) ||
        !strings(entry['requiredApprovals']) ||
        !strings(entry['requiredEvidence'])
      ) {
        throw new Error('Invalid or ambiguous activation transition.');
      }
      seenTargets.add(entry['targetState']);
      return {
        targetState: entry['targetState'],
        permitted: entry['permitted'],
        reasons: [...entry['reasons']],
        requiredApprovals: [...entry['requiredApprovals']],
        requiredEvidence: [...entry['requiredEvidence']],
      };
    });
    return {
      moduleId: module['moduleId'],
      currentState: module['currentState'],
      allowedTransitions,
    };
  });
  return { tenantId: value['tenantId'], modules };
}

function ids(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,\n]/u)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
}

let instance = 0;

/** Mount without a framework or server. The caller supplies the authoritative command port. */
export function mountActivationConsole(
  host: HTMLElement,
  initialSnapshot: ActivationConsoleSnapshotV1,
  port: ActivationConsolePortV1,
): { readonly refresh: () => Promise<void>; readonly destroy: () => void } {
  const browser = host.ownerDocument.defaultView;
  if (browser === null) throw new Error('Activation console requires a browser document.');
  const BrowserFormData = browser.FormData;
  let snapshot = snapshotCopy(initialSnapshot);
  const tenantId = snapshot.tenantId;
  const prefix = `activation-console-${++instance}`;
  const drafts = new Map<string, Draft>();
  let busy = false;
  let destroyed = false;
  let requiresRefresh = false;
  let submittedModuleId: string | undefined;
  let message = 'Choose a module transition to request.';
  let error = false;

  function draftFor(module: Module): Draft {
    let draft = drafts.get(module.moduleId);
    if (draft === undefined) {
      draft = {
        target: module.allowedTransitions.find((entry) => entry.permitted)?.targetState ?? '',
        evidence: '',
        approvals: '',
      };
      drafts.set(module.moduleId, draft);
    }
    return draft;
  }

  function render(focusId?: string): void {
    if (destroyed) return;
    const rows = snapshot.modules
      .map((module, index) => {
        const draft = draftFor(module);
        const selected = module.allowedTransitions.find(
          (entry) => entry.targetState === draft.target,
        );
        const id = `${prefix}-${index}`;
        return `<tr><th scope="row">${escapeHtml(module.moduleId)}</th>
        <td data-current-state>${escapeHtml(module.currentState)}</td>
        <td>${
          module.allowedTransitions
            .map(
              (
                entry,
              ) => `<section aria-label="${escapeHtml(`${module.moduleId}: ${entry.targetState} requirements`)}">
          <h3>${escapeHtml(entry.targetState)}</h3>
          <p>${entry.permitted ? 'Request available; the server must validate it.' : 'Request unavailable.'}</p>
          ${list(entry.reasons, 'No additional reasons supplied.')}
          <h4>Required approvals</h4>${list(entry.requiredApprovals, 'None listed.')}
          <h4>Required evidence</h4>${list(entry.requiredEvidence, 'None listed.')}
        </section>`,
            )
            .join('') || '<p>No transitions available.</p>'
        }</td>
        <td><form data-module-index="${index}" aria-label="${escapeHtml(`Request transition for ${module.moduleId}`)}">
          <fieldset${busy ? ' disabled' : ''}><legend>Request transition for ${escapeHtml(module.moduleId)}</legend>
          <label for="${id}-target">Target state</label>
          <select id="${id}-target" name="target"${module.allowedTransitions.some((entry) => entry.permitted) ? '' : ' disabled'}>
            <option value=""${draft.target === '' ? ' selected' : ''}>Choose a target state</option>
            ${module.allowedTransitions.map((entry) => `<option value="${escapeHtml(entry.targetState)}"${draft.target === entry.targetState ? ' selected' : ''}${entry.permitted ? '' : ' disabled'}>${escapeHtml(entry.targetState)}</option>`).join('')}
          </select>
          <label for="${id}-evidence">Evidence IDs</label>
          <textarea id="${id}-evidence" name="evidence" aria-describedby="${id}-help"${selected !== undefined && selected.requiredEvidence.length > 0 ? ' required' : ''}>${escapeHtml(draft.evidence)}</textarea>
          <label for="${id}-approvals">Approval IDs</label>
          <textarea id="${id}-approvals" name="approvals" aria-describedby="${id}-help"${selected !== undefined && selected.requiredApprovals.length > 0 ? ' required' : ''}>${escapeHtml(draft.approvals)}</textarea>
          <p id="${id}-help">Enter existing IDs, separated by commas or new lines. IDs do not establish approval or authority; the server validates every request.</p>
          <button type="submit"${selected?.permitted === true && !requiresRefresh ? '' : ' disabled'}>Request transition</button>
          </fieldset></form></td></tr>`;
      })
      .join('');
    host.innerHTML = `<section data-activation-console aria-labelledby="${prefix}-title" aria-busy="${busy}">
      <style>
        [data-activation-console] { font: 1rem/1.5 system-ui, sans-serif; color: #182b40; padding: 1rem; max-width: 90rem; margin: auto; }
        [data-activation-console] h2 { margin: 0; }
        [data-activation-console] h3, [data-activation-console] h4 { margin: .6rem 0 .2rem; }
        [data-activation-console] p, [data-activation-console] ul { margin: .4rem 0 .8rem; }
        [data-activation-console] [role="status"] { background: #edf4fa; border-left: .25rem solid #2c6287; padding: .75rem; margin: 1rem 0; }
        [data-activation-console] [role="alert"] { color: #852c1b; border: 1px solid #852c1b; padding: .75rem; }
        [data-activation-console] .activation-matrix { overflow-x: auto; margin-top: 1rem; }
        [data-activation-console] table { border-collapse: collapse; width: 100%; text-align: left; }
        [data-activation-console] caption { text-align: left; font-weight: 600; padding: .75rem 0; }
        [data-activation-console] th, [data-activation-console] td { border: 1px solid #bdcbd6; padding: .8rem; vertical-align: top; }
        [data-activation-console] thead { background: #edf4fa; }
        [data-activation-console] fieldset { border: 0; margin: 0; padding: 0; min-width: 15rem; }
        [data-activation-console] label { display: block; margin-top: .7rem; font-weight: 600; }
        [data-activation-console] select, [data-activation-console] textarea { box-sizing: border-box; width: 100%; padding: .5rem; font: inherit; }
        [data-activation-console] button { font: inherit; padding: .5rem .8rem; cursor: pointer; }
        [data-activation-console] button:disabled { cursor: default; }
        [data-activation-console] :focus-visible { outline: 3px solid #216da3; outline-offset: 3px; }
      </style>
      <h2 id="${prefix}-title">Activation console</h2>
      <p>Tenant: ${escapeHtml(tenantId)}</p>
      <p>States come from the supplied snapshot. A request does not activate a module.</p>
      <p>A module at <strong>simulated</strong> is switched on. Request <strong>scaffolded</strong> to switch it off; its features then refuse.</p>
      <div role="status" aria-live="polite" aria-atomic="true">${escapeHtml(message)}</div>
      ${error ? `<p role="alert">${escapeHtml(message)}</p>` : ''}
      <button id="${prefix}-refresh" type="button" data-refresh${busy ? ' disabled' : ''}>Refresh activation snapshot</button>
      <div class="activation-matrix" role="region" aria-label="Activation matrix" tabindex="0">
      <table><caption>Module activation states and transition requirements</caption>
        <thead><tr><th scope="col">Module</th><th scope="col">Current state</th><th scope="col">Requirements</th><th scope="col">Request</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      ${snapshot.modules.length === 0 ? '<p>No modules in this snapshot.</p>' : ''}
      </section>`;
    if (focusId !== undefined) host.ownerDocument.getElementById(focusId)?.focus();
  }

  function capture(form: HTMLFormElement, module: Module): Draft {
    const fields = new BrowserFormData(form);
    const field = (name: string): string => {
      const value = fields.get(name);
      return typeof value === 'string' ? value : '';
    };
    const draft = {
      target: field('target'),
      evidence: field('evidence'),
      approvals: field('approvals'),
    };
    drafts.set(module.moduleId, draft);
    return draft;
  }

  async function load(): Promise<void> {
    const next = snapshotCopy(await port.loadSnapshot(tenantId), tenantId);
    if (destroyed) return;
    snapshot = next;
    // Keep unsent drafts within this mounted tenant, including explicit refreshes.
    // Clear the submitted module only after refresh succeeds, including pending/unknown
    // outcomes, so its old IDs are not carried into a fresh request. Refusals can retry.
    for (const moduleId of drafts.keys()) {
      if (
        moduleId === submittedModuleId ||
        !next.modules.some((module) => module.moduleId === moduleId)
      ) {
        drafts.delete(moduleId);
      }
    }
    submittedModuleId = undefined;
    requiresRefresh = false;
  }

  async function refresh(): Promise<void> {
    if (busy || destroyed) return;
    busy = true;
    error = false;
    message = 'Refreshing activation snapshot…';
    render();
    try {
      await load();
      message = 'Activation snapshot refreshed.';
    } catch {
      requiresRefresh = true;
      error = true;
      message =
        'Snapshot refresh failed. Displayed states are unchanged; refresh before another request.';
    } finally {
      busy = false;
      render(`${prefix}-refresh`);
    }
  }

  async function submit(form: HTMLFormElement): Promise<void> {
    if (busy || destroyed) return;
    if (requiresRefresh) {
      error = true;
      message = 'Refresh the activation snapshot before another request.';
      render();
      return;
    }
    const module = snapshot.modules[Number(form.dataset['moduleIndex'])];
    if (module === undefined) return;
    const draft = capture(form, module);
    const transition = module.allowedTransitions.find(
      (entry) => entry.targetState === draft.target,
    );
    if (transition?.permitted !== true) {
      error = true;
      message = 'This transition is unavailable. Refresh the snapshot for current choices.';
      render();
      return;
    }
    const evidenceIds = ids(draft.evidence);
    const approvalIds = ids(draft.approvals);
    if (
      (transition.requiredEvidence.length > 0 && evidenceIds.length === 0) ||
      (transition.requiredApprovals.length > 0 && approvalIds.length === 0)
    ) {
      error = true;
      message = 'Supply the listed evidence and approval IDs before requesting a transition.';
      render();
      return;
    }
    const focusId = form.querySelector<HTMLSelectElement>('select')?.id;
    submittedModuleId = module.moduleId;
    busy = true;
    error = false;
    message = 'Transition request in progress. Displayed states are unchanged.';
    render();
    try {
      const result = await port.requestTransition({
        tenantId,
        moduleId: module.moduleId,
        targetState: transition.targetState,
        evidenceIds,
        approvalIds,
      });
      if (destroyed) return;
      if (
        !isRecord(result) ||
        !strings(result.reasons) ||
        !['accepted', 'refused', 'pending'].includes(result.status)
      ) {
        throw new Error('Invalid transition response.');
      }
      const reasons = result.reasons.length > 0 ? ` ${result.reasons.join(' ')}` : '';
      if (result.status === 'accepted') {
        message = 'Request accepted. Refreshing the authoritative snapshot…';
        render();
        try {
          await load();
          message = `Request accepted; the refreshed snapshot is displayed.${reasons}`;
        } catch {
          requiresRefresh = true;
          error = true;
          message =
            'Request accepted, but snapshot refresh failed. Displayed states are unchanged; refresh before another request.';
        }
      } else {
        if (result.status === 'refused') submittedModuleId = undefined;
        requiresRefresh = result.status === 'pending';
        error = result.status === 'refused';
        message = `${result.status === 'refused' ? 'Request refused.' : 'Request pending.'}${reasons} Displayed states are unchanged.`;
      }
    } catch {
      requiresRefresh = true;
      error = true;
      message =
        'Transition request failed; its outcome is unknown. Displayed states are unchanged. Refresh before another request.';
    } finally {
      busy = false;
      render(focusId);
    }
  }

  const onSubmit = (event: Event): void => {
    event.preventDefault();
    const form = event.target;
    if (form instanceof browser.HTMLFormElement) void submit(form);
  };
  const onChange = (event: Event): void => {
    if (busy || destroyed) return;
    const select = event.target;
    if (!(select instanceof browser.HTMLSelectElement)) return;
    const form = select.form;
    if (form === null) return;
    const module = snapshot.modules[Number(form.dataset['moduleIndex'])];
    if (module === undefined) return;
    capture(form, module);
    render(select.id);
  };
  const onInput = (event: Event): void => {
    if (busy || destroyed) return;
    const input = event.target;
    if (!(input instanceof browser.HTMLTextAreaElement) || input.form === null) return;
    const module = snapshot.modules[Number(input.form.dataset['moduleIndex'])];
    if (module !== undefined) capture(input.form, module);
  };
  const onClick = (event: Event): void => {
    const target = event.target;
    if (target instanceof browser.HTMLElement && target.hasAttribute('data-refresh')) {
      void refresh();
    }
  };
  host.addEventListener('submit', onSubmit);
  host.addEventListener('change', onChange);
  host.addEventListener('input', onInput);
  host.addEventListener('click', onClick);
  render();
  return {
    refresh,
    destroy: () => {
      destroyed = true;
      host.removeEventListener('submit', onSubmit);
      host.removeEventListener('change', onChange);
      host.removeEventListener('input', onInput);
      host.removeEventListener('click', onClick);
      host.replaceChildren();
    },
  };
}

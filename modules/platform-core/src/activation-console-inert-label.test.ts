import { describe, expect, it } from 'vitest';
import { projectActivationConsoleInertLabelV1 } from './activation-console-inert-label.js';

const SAMPLE = '<img src=x onerror=alert(1)> & "synthetic" <script>throw 1</script>';
const MODULE_ID = 'synthetic.module.do-not-display';
const TARGET_STATE = 'synthetic-target-do-not-display';
const FIXTURE_MODULE = 'synthetic.activation-console.demo';
const FIXTURE_STATE = 'simulated';

type Projection = ReturnType<typeof projectActivationConsoleInertLabelV1>;

function project(
  reasons: readonly unknown[],
  moduleLabels?: Readonly<Record<string, unknown>> | undefined,
  targetStateLabels?: Readonly<Record<string, unknown>> | undefined,
  moduleId = MODULE_ID,
  targetState = TARGET_STATE,
): Projection {
  return projectActivationConsoleInertLabelV1(
    moduleId,
    targetState,
    reasons,
    moduleLabels,
    targetStateLabels,
  );
}

function admitted(result: Projection) {
  if ('status' in result) {
    throw new Error(`expected a projection, received ${result.code}`);
  }
  return result;
}

describe('projectActivationConsoleInertLabelV1', () => {
  it('returns catalog text unchanged when it has 1 to 200 code points and is not blank', () => {
    const text = ` ${'a'.repeat(198)} `;
    expect([...text].length).toBe(200);
    const result = admitted(
      project(['kept'], { [MODULE_ID]: text }, { [TARGET_STATE]: 'Simulated' }),
    );
    expect(result.moduleLabel).toEqual({ status: 'labelled', text });
    expect(result.targetStateLabel).toEqual({ status: 'labelled', text: 'Simulated' });
    expect(text.trim()).not.toBe(text);
  });

  it('returns unlabelled without substituting the module id or target state', () => {
    const cases: Array<Readonly<Record<string, unknown>> | undefined> = [
      undefined,
      {},
      { [MODULE_ID]: '   ' },
      { [MODULE_ID]: '\t\n' },
      { [MODULE_ID]: 42 },
      { [MODULE_ID]: null },
      { [MODULE_ID]: { text: MODULE_ID } },
      { [MODULE_ID]: Object('visible-boxed') },
      { [MODULE_ID]: 'a'.repeat(201) },
      { other: 'Visible demo' },
    ];
    for (const moduleLabels of cases) {
      const result = admitted(project(['kept'], moduleLabels, { [TARGET_STATE]: '   ' }));
      expect(result.moduleLabel).toEqual({ status: 'unlabelled' });
      expect(result.targetStateLabel).toEqual({ status: 'unlabelled' });
      expect(Object.keys(result.moduleLabel)).toEqual(['status']);
      const encoded = JSON.stringify(result);
      expect(encoded).not.toContain(MODULE_ID);
      expect(encoded).not.toContain(TARGET_STATE);
      expect(encoded).not.toContain('visible-boxed');
      expect(encoded).not.toContain('Visible demo');
    }
  });

  it('can label one field while the other stays unlabelled', () => {
    const result = admitted(project(['kept'], { [MODULE_ID]: 'Visible demo' }, {}));
    expect(result.moduleLabel).toEqual({ status: 'labelled', text: 'Visible demo' });
    expect(result.targetStateLabel).toEqual({ status: 'unlabelled' });
    expect(JSON.stringify(result)).not.toContain(MODULE_ID);
  });

  it('copies reasons as inert text and refuses the whole projection when one exceeds 500 code points', () => {
    const exact = 'r'.repeat(500);
    const admittedResult = admitted(
      project(['', exact], { [MODULE_ID]: SAMPLE }, { [TARGET_STATE]: SAMPLE }),
    );
    expect(admittedResult.reasons).toEqual([
      { text: '', inert: true },
      { text: exact, inert: true },
    ]);

    const refused = project(
      ['short', `${'R'.repeat(501)}`],
      { [MODULE_ID]: SAMPLE },
      { [TARGET_STATE]: 'state label' },
    );
    expect(refused).toEqual({ status: 'refused', code: 'reason-too-long' });
    expect(Object.keys(refused).sort()).toEqual(['code', 'status']);
    const encoded = JSON.stringify(refused);
    expect(encoded).not.toContain(SAMPLE);
    expect(encoded).not.toContain('state label');
    expect(encoded).not.toContain('short');
    expect(encoded).not.toContain('moduleLabel');
    expect(encoded).not.toContain('markupInterpreted');
  });

  it('refuses a non-string reason as reason-not-text and does not echo the value', () => {
    const bait = { leak: MODULE_ID, sample: SAMPLE };
    const nonStringFirst = project([bait, 'x'.repeat(501)]);
    expect(nonStringFirst).toEqual({ status: 'refused', code: 'reason-not-text' });
    expect(JSON.stringify(nonStringFirst)).not.toContain(SAMPLE);
    expect(JSON.stringify(nonStringFirst)).not.toContain(MODULE_ID);

    const tooLongFirst = project(['y'.repeat(501), bait]);
    expect(tooLongFirst).toEqual({ status: 'refused', code: 'reason-too-long' });
    expect(JSON.stringify(tooLongFirst)).not.toContain(SAMPLE);

    expect(project([null])).toEqual({ status: 'refused', code: 'reason-not-text' });
    expect(project([1])).toEqual({ status: 'refused', code: 'reason-not-text' });
    expect(project(undefined as unknown as readonly unknown[])).toEqual({
      status: 'refused',
      code: 'reason-not-text',
    });
  });

  it('round-trips the 67-character ACSC-011 sample and records that markup is not interpreted', () => {
    expect(SAMPLE.length).toBe(67);
    expect([...SAMPLE].length).toBe(67);
    const result = admitted(
      project(
        [SAMPLE],
        { [FIXTURE_MODULE]: SAMPLE },
        { [FIXTURE_STATE]: SAMPLE },
        FIXTURE_MODULE,
        FIXTURE_STATE,
      ),
    );
    expect(result).toEqual({
      moduleLabel: { status: 'labelled', text: SAMPLE },
      targetStateLabel: { status: 'labelled', text: SAMPLE },
      reasons: [{ text: SAMPLE, inert: true }],
      markupInterpreted: false,
    });
    expect(Object.keys(result).sort()).toEqual([
      'markupInterpreted',
      'moduleLabel',
      'reasons',
      'targetStateLabel',
    ]);
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain('executableNodesCreated');
    expect(encoded).not.toContain('eventHandlersInstalled');
    expect(encoded).not.toContain('executable-node');
    expect(encoded).not.toContain('event-handler');
    expect(encoded).not.toContain(FIXTURE_MODULE);
    expect(encoded).not.toContain(FIXTURE_STATE);
  });

  it('does not mutate the reason list or the catalogs', () => {
    const reasons: unknown[] = ['alpha'];
    const moduleLabels: Record<string, unknown> = { [MODULE_ID]: '  Demo label  ' };
    const targetStateLabels: Record<string, unknown> = { [TARGET_STATE]: 'Simulated' };
    const beforeModules = Object.keys(moduleLabels);
    const beforeTargets = Object.keys(targetStateLabels);
    const result = admitted(project(reasons, moduleLabels, targetStateLabels));
    reasons[0] = 'beta';
    reasons.push('gamma');
    moduleLabels[MODULE_ID] = 'changed';
    targetStateLabels[TARGET_STATE] = 'changed-state';
    expect(result.reasons).toEqual([{ text: 'alpha', inert: true }]);
    expect(result.moduleLabel).toEqual({ status: 'labelled', text: '  Demo label  ' });
    expect(result.targetStateLabel).toEqual({ status: 'labelled', text: 'Simulated' });
    expect(Object.keys(moduleLabels)).toEqual(beforeModules);
    expect(Object.keys(targetStateLabels)).toEqual(beforeTargets);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.reasons)).toBe(true);
  });

  it('counts label and reason limits in Unicode code points', () => {
    const emoji = '🙂';
    expect(emoji.length).toBe(2);
    expect([...emoji].length).toBe(1);
    const twoHundred = emoji.repeat(200);
    const labelled = admitted(
      project([emoji.repeat(500)], { [MODULE_ID]: twoHundred }, { [TARGET_STATE]: twoHundred }),
    );
    expect(labelled.moduleLabel).toEqual({ status: 'labelled', text: twoHundred });
    expect(labelled.reasons).toEqual([{ text: emoji.repeat(500), inert: true }]);

    const overLabel = admitted(
      project(['kept'], { [MODULE_ID]: emoji.repeat(201) }, { [TARGET_STATE]: 'ok' }),
    );
    expect(overLabel.moduleLabel).toEqual({ status: 'unlabelled' });

    const overReason = project([emoji.repeat(501)], { [MODULE_ID]: 'Visible demo' });
    expect(overReason).toEqual({ status: 'refused', code: 'reason-too-long' });
    expect(JSON.stringify(overReason)).not.toContain(emoji);
    expect(JSON.stringify(overReason)).not.toContain('Visible demo');
  });

  it('ignores a catalog value inherited from the prototype', () => {
    const proto = { [MODULE_ID]: 'from-prototype' };
    const moduleLabels = Object.create(proto) as Record<string, unknown>;
    expect(Object.hasOwn(moduleLabels, MODULE_ID)).toBe(false);
    const result = admitted(project(['kept'], moduleLabels, { [TARGET_STATE]: 'from-own' }));
    expect(result.moduleLabel).toEqual({ status: 'unlabelled' });
    expect(result.targetStateLabel).toEqual({ status: 'labelled', text: 'from-own' });
    expect(JSON.stringify(result)).not.toContain('from-prototype');
  });

  it('returns unlabelled when reading a catalog value throws and does not copy the error text', () => {
    const moduleLabels = new Proxy(
      { [MODULE_ID]: 'unused' },
      {
        get(target, prop, receiver) {
          if (prop === MODULE_ID) {
            throw new Error(SAMPLE);
          }
          return Reflect.get(target, prop, receiver);
        },
      },
    ) as Record<string, unknown>;
    const result = admitted(project(['kept'], moduleLabels, { [TARGET_STATE]: 'Simulated' }));
    expect(result.moduleLabel).toEqual({ status: 'unlabelled' });
    expect(result.targetStateLabel).toEqual({ status: 'labelled', text: 'Simulated' });
    expect(result.reasons).toEqual([{ text: 'kept', inert: true }]);
    expect(JSON.stringify(result)).not.toContain(SAMPLE);
    expect(JSON.stringify(result)).not.toContain('unused');
  });

  it('does not read catalogs when a reason already refuses the projection', () => {
    const moduleLabels = new Proxy(
      {},
      {
        get() {
          throw new Error(SAMPLE);
        },
        has() {
          throw new Error(SAMPLE);
        },
      },
    ) as Record<string, unknown>;
    const result = project(['z'.repeat(501)], moduleLabels, moduleLabels);
    expect(result).toEqual({ status: 'refused', code: 'reason-too-long' });
    expect(JSON.stringify(result)).not.toContain(SAMPLE);
  });

  it('refuses reason-not-text when reading the reason list throws and does not echo the error', () => {
    const reasons = new Proxy(['kept'], {
      get() {
        throw new Error(SAMPLE);
      },
    }) as unknown as readonly unknown[];
    const result = project(reasons, { [MODULE_ID]: SAMPLE });
    expect(result).toEqual({ status: 'refused', code: 'reason-not-text' });
    expect(JSON.stringify(result)).not.toContain(SAMPLE);
    expect(JSON.stringify(result)).not.toContain('moduleLabel');
  });
});

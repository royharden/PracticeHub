import { describe, expect, it } from 'vitest';

import { createIncidentBoundOnCallRoster } from './incident-bound-oncall-roster.js';
import type { IncidentBoundOnCallRosterInput } from './incident-bound-oncall-roster.js';
import { OnCallError } from './oncall.js';
import type { OnCallSlot } from './oncall.js';

const at = '2026-10-30T12:00:00Z';
const end = '2026-10-30T13:00:00Z';
const slot = (changes: Partial<OnCallSlot> = {}): OnCallSlot => ({
  slotId: 'slot-synthetic',
  rotationId: 'rotation-synthetic',
  kind: 'rotation',
  memberRef: 'member-synthetic',
  serviceScopes: ['scope-synthetic'],
  windowStart: at,
  windowEnd: end,
  status: 'scheduled',
  ...changes,
});
const input = (
  changes: Partial<IncidentBoundOnCallRosterInput> = {},
): IncidentBoundOnCallRosterInput => ({
  tenantId: 'tenant-synthetic',
  atIso: at,
  requiredServiceScope: 'scope-synthetic',
  slots: [slot()],
  ...changes,
});

describe('incident-bound real oncall resolution', () => {
  it('captures a qualified owner at the inclusive start and serves only the exact tenant', () => {
    const roster = createIncidentBoundOnCallRoster(input());
    expect(roster.primary('tenant-synthetic')).toBe('member-synthetic');
    for (const tenant of ['other-synthetic', '', ' tenant-synthetic', '__proto__'])
      expect(roster.primary(tenant)).toBeNull();
    expect(Object.isFrozen(roster)).toBe(true);
  });
  it('selects a qualified override using the actual resolver', () => {
    const roster = createIncidentBoundOnCallRoster(
      input({
        slots: [
          slot(),
          slot({
            slotId: 'override-synthetic',
            kind: 'override',
            status: 'overridden',
            memberRef: 'override-member-synthetic',
          }),
        ],
      }),
    );
    expect(roster.primary('tenant-synthetic')).toBe('override-member-synthetic');
  });
  it('skips an unqualified override in favor of the qualified rotation', () => {
    const roster = createIncidentBoundOnCallRoster(
      input({
        slots: [
          slot({
            kind: 'override',
            slotId: 'excluded-synthetic',
            memberRef: 'excluded-synthetic',
            serviceScopes: ['unrelated-synthetic'],
          }),
          slot(),
        ],
      }),
    );
    expect(roster.primary('tenant-synthetic')).toBe('member-synthetic');
  });
  it.each([
    { label: 'vacated', slots: [slot({ status: 'vacated' })] },
    { label: 'gap', slots: [] },
    { label: 'no qualified cover', slots: [slot({ serviceScopes: ['unrelated-synthetic'] })] },
  ])('returns no owner for $label', ({ slots }) => {
    expect(
      createIncidentBoundOnCallRoster(input({ slots })).primary('tenant-synthetic'),
    ).toBeNull();
  });
  it('excludes the ending slot and includes the starting replacement at the boundary', () => {
    expect(
      createIncidentBoundOnCallRoster(input({ atIso: end })).primary('tenant-synthetic'),
    ).toBeNull();
    expect(
      createIncidentBoundOnCallRoster(
        input({
          atIso: end,
          slots: [
            slot(),
            slot({
              memberRef: 'next-synthetic',
              slotId: 'next-synthetic',
              windowStart: end,
              windowEnd: '2026-10-30T14:00:00Z',
            }),
          ],
        }),
      ).primary('tenant-synthetic'),
    ).toBe('next-synthetic');
  });
  it('captures once without retaining mutable arrays or slot records; a new adapter sees the new schedule', () => {
    const scopes = ['scope-synthetic'];
    const first = { ...slot(), serviceScopes: scopes };
    const slots: OnCallSlot[] = [first];
    const bound = input({ slots });
    const old = createIncidentBoundOnCallRoster(bound);
    first.memberRef = 'changed-synthetic';
    scopes.splice(0, 1, 'unrelated-synthetic');
    slots.splice(0, 1, slot({ memberRef: 'replacement-synthetic' }));
    expect(old.primary('tenant-synthetic')).toBe('member-synthetic');
    expect(createIncidentBoundOnCallRoster(bound).primary('tenant-synthetic')).toBe(
      'replacement-synthetic',
    );
    expect(old.primary('tenant-synthetic')).toBe('member-synthetic');
    expect(
      createIncidentBoundOnCallRoster({ ...bound, atIso: end }).primary('tenant-synthetic'),
    ).toBeNull();
  });
  const malformed: readonly { label: string; value: unknown }[] = [
    { label: 'missing input', value: undefined },
    { label: 'null input', value: null },
    { label: 'missing scope', value: { tenantId: 'tenant-synthetic', atIso: at, slots: [slot()] } },
    { label: 'empty scope', value: input({ requiredServiceScope: '' }) },
    { label: 'whitespace scope', value: input({ requiredServiceScope: ' scope-synthetic ' }) },
    { label: 'blank tenant', value: input({ tenantId: ' ' }) },
    { label: 'invalid instant', value: input({ atIso: 'private-arbitrary-error-text' }) },
    { label: 'null schedule', value: { ...input(), slots: null } },
    { label: 'sparse schedule', value: input({ slots: new Array<OnCallSlot>(1) }) },
    { label: 'malformed entry', value: { ...input(), slots: [null] } },
    { label: 'empty member', value: input({ slots: [slot({ memberRef: '' })] }) },
    { label: 'invalid window', value: input({ slots: [slot({ windowEnd: at })] }) },
    {
      label: 'malformed vacated slot alongside valid cover',
      value: input({
        slots: [slot(), slot({ status: 'vacated', windowEnd: 'private-arbitrary-error-text' })],
      }),
    },
    { label: 'nonstring scope', value: { ...input(), slots: [{ ...slot(), serviceScopes: [3] }] } },
    {
      label: 'throwing input getter',
      value: {
        get tenantId() {
          throw new Error('private-arbitrary-error-text');
        },
      },
    },
    {
      label: 'throwing slot getter',
      value: {
        ...input(),
        slots: [
          {
            get slotId() {
              throw new Error('private-arbitrary-error-text');
            },
          },
        ],
      },
    },
  ];
  it.each(malformed)('bounds refusal for $label', ({ value }) => {
    let result: unknown;
    try {
      result = createIncidentBoundOnCallRoster(value as IncidentBoundOnCallRosterInput);
    } catch (error) {
      result = error;
    }
    expect(result).toBeInstanceOf(OnCallError);
    expect(result).toHaveProperty('message', 'Invalid incident-bound on-call roster input.');
    expect(result).not.toHaveProperty('primary');
    expect(result).not.toHaveProperty('cause');
  });
});

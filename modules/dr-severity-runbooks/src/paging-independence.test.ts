import { describe, expect, it, vi } from 'vitest';

import { SeverityRouter } from './router.js';
import { Wp023OnCallDoubleV1 } from './testing/wp023-oncall-double-v1.js';
import { Wp120PagerDoubleV1 } from './testing/wp120-pager-double-v1.js';
import type { Incident, PagerPort } from './types.js';

const incident: Incident = {
  tenantId: 'northwind-synthetic',
  incidentId: 'incident-synthetic',
  severity: 'sev1',
  runbookRef: 'runbook-pager-outage-synthetic',
  occurredAt: '2026-10-29T00:00:00.000Z',
};
const pageInput = {
  tenantId: incident.tenantId,
  incidentId: incident.incidentId,
  memberRef: 'oncall-synthetic',
};
const make = () => {
  const roster = new Wp023OnCallDoubleV1();
  roster.setPrimary(incident.tenantId, pageInput.memberRef);
  const primary = new Wp120PagerDoubleV1();
  const independent = new Wp120PagerDoubleV1();
  return {
    roster,
    primary,
    independent,
    router: new SeverityRouter(roster, primary, independent),
  };
};

describe('local independent paging journey', () => {
  it.each(['sev1', 'sev2'] as const)(
    'delivers %s without a duplicate fallback page',
    (severity) => {
      const { router, primary, independent } = make();
      const decision = router.route({ ...incident, severity });
      expect(primary.snapshot()).toEqual([pageInput]);
      expect(independent.snapshot()).toEqual([]);
      expect(decision.deliveryStatus).toBe('primary_delivered');
      expect(decision.deliveryAttempts).toEqual([{ path: 'primary', outcome: 'delivered' }]);
      expect(decision.pagerDelivered).toBe(true);
      expect(decision.pagingIndependent).toBe(false);
    },
  );

  it('uses the separate path during outage and returns to primary after recovery', () => {
    const { router, primary, independent } = make();
    primary.vendorDown = true;
    const failedOver = router.route(incident);
    expect(primary.snapshot()).toEqual([pageInput]);
    expect(independent.snapshot()).toEqual([pageInput]);
    expect(failedOver).toMatchObject({
      ...incident,
      pagerDelivered: true,
      pagingIndependent: true,
      deliveryStatus: 'fallback_delivered',
      deliveryAttempts: [
        { path: 'primary', outcome: 'vendor_down' },
        { path: 'independent', outcome: 'delivered' },
      ],
    });
    primary.vendorDown = false;
    const recovered = router.route({ ...incident, incidentId: 'incident-recovered-synthetic' });
    expect(recovered.deliveryStatus).toBe('primary_delivered');
    expect(recovered.pagingIndependent).toBe(false);
    expect(recovered.deliveryAttempts).toEqual([{ path: 'primary', outcome: 'delivered' }]);
    expect(primary.snapshot()).toHaveLength(2);
    expect(independent.snapshot()).toHaveLength(1);
    expect(failedOver.deliveryAttempts).toHaveLength(2);
  });

  it.each(['absent', 'same-object'] as const)('reports degraded when fallback is %s', (mode) => {
    const { roster, primary } = make();
    primary.vendorDown = true;
    const router = new SeverityRouter(roster, primary, mode === 'absent' ? undefined : primary);
    const decision = router.route(incident);
    expect(primary.snapshot()).toEqual([pageInput]);
    expect(decision).toMatchObject({
      pagerDelivered: false,
      pagingIndependent: false,
      deliveryStatus: 'degraded',
      deliveryAttempts: [{ path: 'primary', outcome: 'vendor_down' }],
    });
    expect(decision.channels).toEqual(['pager', 'in-app', 'runbook']);
    expect(decision.runbookRef).toBe(incident.runbookRef);
  });

  it('still reaches fallback if primary throws, without exposing exception contents', () => {
    const { roster, independent } = make();
    const primary: PagerPort = {
      page: vi.fn(() => {
        throw new Error('opaque failure');
      }),
    };
    const decision = new SeverityRouter(roster, primary, independent).route(incident);
    expect(independent.snapshot()).toEqual([pageInput]);
    expect(decision.deliveryAttempts).toEqual([
      { path: 'primary', outcome: 'failed' },
      { path: 'independent', outcome: 'delivered' },
    ]);
    expect(decision.deliveryStatus).toBe('fallback_delivered');
  });

  it.each(['vendor_down', 'throws'] as const)(
    'retains both failure facts when fallback %s',
    (mode) => {
      const { roster, primary } = make();
      primary.vendorDown = true;
      const page = vi.fn(() => {
        if (mode === 'throws') throw new Error('opaque fallback failure');
        return 'vendor_down' as const;
      });
      const decision = new SeverityRouter(roster, primary, { page }).route(incident);
      expect(page).toHaveBeenCalledExactlyOnceWith(pageInput);
      expect(decision).toMatchObject({
        pagerDelivered: false,
        pagingIndependent: false,
        deliveryStatus: 'degraded',
        runbookRef: incident.runbookRef,
        occurredAt: incident.occurredAt,
        deliveryAttempts: [
          { path: 'primary', outcome: 'vendor_down' },
          { path: 'independent', outcome: mode === 'throws' ? 'failed' : 'vendor_down' },
        ],
      });
    },
  );

  it.each(['sev3', 'sev4'] as const)(
    'routes %s without depending on roster or pager availability',
    (severity) => {
      const primary = {
        page: vi.fn(() => {
          throw new Error('must not page');
        }),
      };
      const roster = {
        primary: vi.fn(() => {
          throw new Error('must not resolve on-call');
        }),
      };
      const decision = new SeverityRouter(roster, primary).route({ ...incident, severity });
      expect(decision.deliveryStatus).toBe('not_required');
      expect(decision.deliveryAttempts).toEqual([]);
      expect(decision.onCallMemberRef).toBeNull();
      expect(primary.page).not.toHaveBeenCalled();
      expect(roster.primary).not.toHaveBeenCalled();
    },
  );

  it.each(['sev0', 'toString', '__proto__'])(
    'rejects unknown severity %s before any external port call',
    (severity) => {
      const roster = { primary: vi.fn(() => 'oncall-synthetic') };
      const primary = { page: vi.fn(() => 'delivered' as const) };
      const router = new SeverityRouter(roster, primary);
      expect(() =>
        router.route({ ...incident, severity: severity as Incident['severity'] }),
      ).toThrow('UNKNOWN_SEVERITY');
      expect(roster.primary).not.toHaveBeenCalled();
      expect(primary.page).not.toHaveBeenCalled();
    },
  );

  it('refuses missing coverage without sending to either pager', () => {
    const { router, primary, independent } = make();
    expect(() => router.route({ ...incident, tenantId: 'uncovered-synthetic' })).toThrow(
      'NO_COVERAGE',
    );
    expect(primary.snapshot()).toEqual([]);
    expect(independent.snapshot()).toEqual([]);
  });

  it('resolves the current tenant roster for each incident, including fallback', () => {
    const { router, roster, primary, independent } = make();
    router.route(incident);
    roster.setPrimary(incident.tenantId, 'replacement-oncall-synthetic');
    primary.vendorDown = true;
    const changed = router.route({ ...incident, incidentId: 'shift-change-synthetic' });
    expect(changed.onCallMemberRef).toBe('replacement-oncall-synthetic');
    expect(independent.snapshot()).toEqual([
      {
        tenantId: incident.tenantId,
        incidentId: 'shift-change-synthetic',
        memberRef: 'replacement-oncall-synthetic',
      },
    ]);
  });
});

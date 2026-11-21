import type {
  Channel,
  DeliveryAttempt,
  Incident,
  OnCallRosterPort,
  PagerPort,
  RouteDecision,
  Severity,
} from './types.js';
import { SeverityRouterError } from './types.js';

const channelsBySeverity: Record<Severity, readonly Channel[]> = {
  sev1: ['pager', 'in-app', 'runbook'],
  sev2: ['pager', 'in-app', 'runbook'],
  sev3: ['ticket', 'in-app', 'runbook'],
  sev4: ['runbook'],
};

export class SeverityRouter {
  public constructor(
    private readonly onCall: OnCallRosterPort,
    private readonly pager: PagerPort,
    // Deployment must supply a separate failure domain; object identity only rejects a direct alias.
    private readonly independentPager?: PagerPort,
  ) {}

  public route(incident: Incident): RouteDecision {
    if (!Object.prototype.hasOwnProperty.call(channelsBySeverity, incident.severity)) {
      throw new SeverityRouterError('UNKNOWN_SEVERITY');
    }
    const channels = channelsBySeverity[incident.severity];
    if (channels === undefined) throw new SeverityRouterError('UNKNOWN_SEVERITY');
    const needsPage = channels.includes('pager');
    const onCallMemberRef = needsPage ? this.onCall.primary(incident.tenantId) : null;
    if (needsPage && onCallMemberRef === null) {
      throw new SeverityRouterError('NO_COVERAGE');
    }
    let pagerDelivered = false;
    let pagingIndependent = false;
    let deliveryStatus: RouteDecision['deliveryStatus'] = needsPage ? 'degraded' : 'not_required';
    const deliveryAttempts: DeliveryAttempt[] = [];
    if (needsPage && onCallMemberRef !== null) {
      const input = {
        tenantId: incident.tenantId,
        memberRef: onCallMemberRef,
        incidentId: incident.incidentId,
      };
      const attempt = (pager: PagerPort, path: DeliveryAttempt['path']): boolean => {
        let outcome: DeliveryAttempt['outcome'];
        try {
          outcome = pager.page(input);
        } catch {
          // Retain a bounded failure fact; provider exception text may contain sensitive details.
          outcome = 'failed';
        }
        deliveryAttempts.push({ path, outcome });
        return outcome === 'delivered';
      };
      if (attempt(this.pager, 'primary')) {
        pagerDelivered = true;
        deliveryStatus = 'primary_delivered';
      } else if (this.independentPager !== undefined && this.independentPager !== this.pager) {
        pagerDelivered = attempt(this.independentPager, 'independent');
        if (pagerDelivered) {
          pagingIndependent = true;
          deliveryStatus = 'fallback_delivered';
        }
      }
    }
    return {
      tenantId: incident.tenantId,
      incidentId: incident.incidentId,
      severity: incident.severity,
      runbookRef: incident.runbookRef,
      occurredAt: incident.occurredAt,
      channels,
      onCallMemberRef,
      pagerDelivered,
      pagingIndependent,
      deliveryStatus,
      deliveryAttempts,
    };
  }
}

import { describe, expect, it } from 'vitest';

import { canonicalRoleTemplateSeedsV1 } from '../../../modules/identity/src/pdp.js';
import { visitAccess } from './visit-service.js';

const role = (roleKey: string) =>
  canonicalRoleTemplateSeedsV1.filter((template) => template.roleKey === roleKey);

describe('visitAccess', () => {
  it('lets the physician read, write and sign', () => {
    expect(visitAccess(role('physician-app'))).toEqual({ read: true, write: true, sign: true });
  });
  it('lets a nurse draft but not sign', () => {
    expect(visitAccess(role('ma-nurse'))).toEqual({ read: true, write: true, sign: false });
  });
  it('gives front desk, and a person with no role, nothing', () => {
    const nothing = { read: false, write: false, sign: false };
    expect(visitAccess(role('front-desk'))).toEqual(nothing);
    expect(visitAccess([])).toEqual(nothing);
  });
});

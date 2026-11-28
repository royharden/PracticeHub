import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { isActivationAdminEnrollment } from './activation-admin-enrollment.js';
import { createActivationAdminHandler } from './activation-admin-host.js';
import {
  adminConsolePath,
  adminCsrfPlaceholder,
  adminSnapshotPath,
  adminTransitionPath,
} from './activation-console-synthetic-http.js';
import { parseStaffMainConfig } from './staff-main.js';

const origin = 'http://127.0.0.1:20189';
const staffSessionId = 'nsn-staff-journey-abc';
const target = {
  tenantId: 'northwind-synthetic',
  capabilityId: 'documents.intake',
  targetState: 'simulated',
  scope: {},
} as const;
const enrollment = {
  admin: {
    sessionId: 'nsn-admin-journey-abc',
    personId: 'np-riley-chen',
    accountId: 'nsa-riley-chen',
  },
  ordinaryStaff: { personId: 'np-morgan-lee', accountId: 'nsa-morgan-lee' },
  cookie: 'a'.repeat(64),
  csrf: 'b'.repeat(64),
  catalog: [
    {
      ...target,
      id: 'approval',
      validity: 'valid',
      payload: {
        kind: 'approval',
        approval: { role: 'architecture', approverRef: 'synthetic-reviewer' },
      },
    },
    {
      ...target,
      id: 'receipt',
      validity: 'valid',
      payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt' },
    },
  ],
  suggested: { approvalIds: ['approval'], evidenceIds: ['receipt'] },
  rollbackRef: 'synthetic:rollback',
} as const;

describe('activation administrator enrollment', () => {
  it('accepts the reviewed shape', () => {
    expect(isActivationAdminEnrollment(enrollment, staffSessionId)).toBe(true);
  });

  // what_bug_this_catches: ordinary staff, or a shared secret, being enrolled as the administrator.
  it('refuses an administrator that is not separate from ordinary staff', () => {
    const { admin, ordinaryStaff } = enrollment;
    for (const bad of [
      { ...enrollment, admin: { ...admin, sessionId: staffSessionId } },
      { ...enrollment, admin: { ...admin, personId: ordinaryStaff.personId } },
      { ...enrollment, admin: { ...admin, accountId: ordinaryStaff.accountId } },
      { ...enrollment, csrf: enrollment.cookie },
    ]) {
      expect(isActivationAdminEnrollment(bad, staffSessionId)).toBe(false);
    }
  });

  it('refuses malformed secrets, proofs and identifiers', () => {
    for (const bad of [
      { ...enrollment, cookie: 'A'.repeat(64) },
      { ...enrollment, csrf: 'b'.repeat(63) },
      { ...enrollment, catalog: [] },
      { ...enrollment, catalog: [enrollment.catalog[0], enrollment.catalog[0]] },
      { ...enrollment, catalog: [{ ...enrollment.catalog[1], validity: 'expired' }] },
      { ...enrollment, catalog: [{ ...enrollment.catalog[1], payload: { kind: 'evidence' } }] },
      { ...enrollment, suggested: { approvalIds: ['approval'] } },
      { ...enrollment, suggested: { approvalIds: ['approval', 'approval'], evidenceIds: [] } },
      { ...enrollment, rollbackRef: ' ' },
      { ...enrollment, admin: { ...enrollment.admin, role: 'owner' } },
      { ...enrollment, admin: { ...enrollment.admin, sessionId: 'Admin Session' } },
      null,
      'admin',
    ]) {
      expect(isActivationAdminEnrollment(bad, staffSessionId)).toBe(false);
    }
  });

  it('is optional in the staff configuration and refused there when malformed', () => {
    const base = {
      port: 20189,
      sessionId: staffSessionId,
      tenantId: 'northwind-synthetic',
      subjectPersonId: 'np-alex-rivera',
      subjectEndpointId: 'nce-alex-portal-email',
      webRoot: 'dist',
      database: {
        host: '127.0.0.1',
        port: 20180,
        database: 'practicehub',
        user: 'practicehub_app',
        password: 'synthetic',
      },
      objectStore: { synthetic: true },
    };
    expect(parseStaffMainConfig(JSON.stringify(base)).activationAdmin).toBeUndefined();
    expect(
      parseStaffMainConfig(JSON.stringify({ ...base, activationAdmin: enrollment }))
        .activationAdmin,
    ).toEqual(enrollment);
    expect(() =>
      parseStaffMainConfig(
        JSON.stringify({
          ...base,
          activationAdmin: {
            ...enrollment,
            admin: { ...enrollment.admin, sessionId: staffSessionId },
          },
        }),
      ),
    ).toThrow('Invalid activation administrator enrollment');
  });
});

describe('activation administrator handler over the pool', () => {
  function setup(page?: string) {
    // An empty folder stands for a web app that was not built; with a page it holds only that file.
    const webRoot = mkdtempSync(join(tmpdir(), 'ph-admin-page-'));
    if (page !== undefined) writeFileSync(join(webRoot, 'activation-admin.html'), page);
    const pool = {
      connect: vi.fn(async () => {
        throw new Error('synthetic pool outage');
      }),
    };
    const handle = createActivationAdminHandler({
      origin,
      staffSessionId,
      enrollment,
      pool,
      webRoot,
    });
    const snapshot = (cookie?: string) =>
      handle(new Request(origin + adminSnapshotPath, cookie ? { headers: { cookie } } : {}));
    return { pool, handle, snapshot };
  }

  // what_bug_this_catches: a request without the administrator's cookie reaching the database.
  it('refuses a missing, wrong or ordinary-staff cookie before any connection', async () => {
    const { pool, snapshot } = setup();
    for (const cookie of [
      undefined,
      'ph_activation_admin=' + 'c'.repeat(64),
      'ph_activation_admin=' + enrollment.csrf,
      'ph_staff=' + enrollment.cookie,
    ]) {
      expect((await snapshot(cookie)).status).toBe(401);
    }
    expect(pool.connect).not.toHaveBeenCalled();
  });

  // what_bug_this_catches: the enrolled cookie answered from memory instead of the database.
  it('takes a pool connection for the enrolled cookie and reports an outage as unavailable', async () => {
    const { pool, snapshot } = setup();
    const response = await snapshot('ph_activation_admin=' + enrollment.cookie);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'snapshot-unavailable' });
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });

  it('refuses a transition without the CSRF value before any connection', async () => {
    const { pool, handle } = setup();
    const response = await handle(
      new Request(origin + adminTransitionPath, {
        method: 'POST',
        headers: {
          origin,
          cookie: 'ph_activation_admin=' + enrollment.cookie,
          'content-type': 'application/json',
          'x-activation-admin-csrf': enrollment.cookie,
        },
        body: '{}',
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'csrf-refused' });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('serves the built matrix page from the web root with the CSRF value, without a connection', async () => {
    const { pool, handle } = setup('<html><head>' + adminCsrfPlaceholder + '</head></html>');
    const response = await handle(
      new Request(origin + adminConsolePath, {
        headers: { cookie: 'ph_activation_admin=' + enrollment.cookie },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(
      '<html><head><meta name="ph-activation-admin-csrf" content="' +
        enrollment.csrf +
        '" /></head></html>',
    );
    expect(pool.connect).not.toHaveBeenCalled();
  });

  // what_bug_this_catches: a missing or tampered page answered with a page that has no CSRF slot.
  it('reports the page as unavailable when it is not built or has no single CSRF slot', async () => {
    for (const page of [undefined, '<html></html>', adminCsrfPlaceholder + adminCsrfPlaceholder]) {
      const { handle } = setup(page);
      const response = await handle(
        new Request(origin + adminConsolePath, {
          headers: { cookie: 'ph_activation_admin=' + enrollment.cookie },
        }),
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'console-page-unavailable' });
    }
  });
  it('refuses to build a handler from an enrollment that reuses the staff session', () => {
    expect(() =>
      createActivationAdminHandler({
        origin,
        staffSessionId: enrollment.admin.sessionId,
        enrollment,
        pool: { connect: vi.fn() },
        webRoot: 'unused',
      }),
    ).toThrow('Invalid activation administrator enrollment');
  });
});

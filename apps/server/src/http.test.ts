import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStaffHttp } from './http.js';
import { staffAssets } from './local.js';
import type { StaffJourneyService } from './staff-journey.js';

const origin = 'http://127.0.0.1:20166'; // Request injection only; no port is opened or claimed.
function fixture() {
  const status = vi.fn(async () => ({
    mode: 'synthetic-simulated' as const,
    tenantId: 'synthetic-a',
    actorRef: 'synthetic-staff',
    identity: 'verified' as const,
    persistence: { database: 'postgres' as const, blobs: 'volatile' as const },
  }));
  const service: StaffJourneyService = {
    status,
    submit: vi.fn(async () => ({ outcome: 'declined' as const })),
    document: vi.fn(),
    consent: vi.fn(),
    file: vi.fn(),
    sign: vi.fn(),
    queue: vi.fn(async () => []),
    audit: vi.fn(async () => []),
  };
  const asset = vi.fn(async () => new Response('staff app'));
  const handle = createStaffHttp({
    origin,
    sessionId: 'server-only-session',
    service,
    asset,
  });
  const request = (path: string, init: RequestInit = {}) =>
    handle(new Request(origin + path, init));
  async function login() {
    const result = await request('/api/session', {
      method: 'POST',
      headers: { origin },
    });
    const value = (await result.json()) as { csrf: string };
    return {
      cookie: (result.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
      'x-staff-csrf': value.csrf,
      origin,
      'content-type': 'application/json',
    };
  }
  return { request, handle, service, status, asset, login };
}

describe('real HTTP boundary with injected service — no listener/domain acceptance', () => {
  it('serves only built assets and refuses source, credential and traversal paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'd140-assets-'));
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<!doctype html><title>Synthetic staff</title>');
    await writeFile(join(root, 'assets', 'index-abc.js'), 'export const synthetic = true;');
    const asset = staffAssets(root);
    expect((await asset('/')).status).toBe(200);
    expect((await asset('/assets/index-abc.js')).headers.get('content-type')).toContain(
      'javascript',
    );
    for (const path of [
      '/src/index.ts',
      '/.env',
      '/.thinking/plan',
      '/assets/../../index.html',
      '/assets/index.js.map',
    ]) {
      expect((await asset(path)).status).toBe(404);
    }
    expect((await asset('/')).headers.get('content-security-policy')).toContain(
      "connect-src 'self'",
    );
  });
  it('refuses non-loopback construction', () => {
    const f = fixture();
    expect(() =>
      createStaffHttp({
        origin: 'http://localhost:20166',
        sessionId: 's',
        service: f.service,
        asset: f.asset,
      }),
    ).toThrow();
  });
  it('serves assets without evaluating domain state', async () => {
    const f = fixture();
    expect(await (await f.request('/')).text()).toBe('staff app');
    expect(f.status).not.toHaveBeenCalled();
  });
  it('refuses unauthenticated readback', async () => {
    const f = fixture();
    expect((await f.request('/api/queue')).status).toBe(401);
    expect(f.service.queue).not.toHaveBeenCalled();
  });
  it('keeps real scenario session server side and issues an HttpOnly cookie', async () => {
    const f = fixture();
    const response = await f.request('/api/session', {
      method: 'POST',
      headers: { origin },
    });
    expect(response.headers.get('set-cookie')).toContain('HttpOnly; SameSite=Strict');
    expect(await response.text()).not.toContain('server-only-session');
    expect(f.status).toHaveBeenCalledWith('server-only-session');
  });
  it('refuses browser-selected session/tenant context before lookup', async () => {
    const f = fixture();
    expect(
      (
        await f.request('/api/session', {
          method: 'POST',
          headers: { origin },
          body: '{"sessionId":"victim"}',
        })
      ).status,
    ).toBe(400);
    expect(f.status).not.toHaveBeenCalled();
  });
  it('refuses cross-origin bootstraps and writes', async () => {
    const f = fixture();
    expect(
      (
        await f.request('/api/session', {
          method: 'POST',
          headers: { origin: 'https://attacker.invalid' },
        })
      ).status,
    ).toBe(403);
    const headers = await f.login();
    expect(
      (
        await f.request('/api/file', {
          method: 'POST',
          headers: { ...headers, origin: 'https://attacker.invalid' },
          body: '{"documentId":"d"}',
        })
      ).status,
    ).toBe(403);
    expect(f.service.file).not.toHaveBeenCalled();
  });
  it('refuses cross-site reads and host rebinding', async () => {
    const f = fixture();
    const headers = await f.login();
    expect(
      (
        await f.request('/api/audit', {
          headers: { ...headers, 'sec-fetch-site': 'cross-site' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request('/api/audit', {
          headers: { ...headers, host: 'evil.invalid' },
        })
      ).status,
    ).toBe(403);
    expect(f.service.audit).not.toHaveBeenCalled();
  });
  it('refuses missing CSRF and ambiguous cookies without effects', async () => {
    const f = fixture();
    const headers = await f.login();
    expect(
      (
        await f.request('/api/file', {
          method: 'POST',
          headers: { ...headers, 'x-staff-csrf': '' },
          body: '{"documentId":"d"}',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await f.request('/api/queue', {
          headers: {
            ...headers,
            cookie: headers.cookie + '; ' + headers.cookie,
          },
        })
      ).status,
    ).toBe(401);
    expect(f.service.file).not.toHaveBeenCalled();
  });
  // what_bug_this_catches: /api/consent was reached by no test, so Withdraw was unexercised.
  it('passes a validated consent change to the server-bound session', async () => {
    const f = fixture();
    const headers = await f.login();
    vi.mocked(f.service.consent).mockResolvedValueOnce({
      documentId: 'd',
      status: 'filed',
      version: 1,
      collectionConsent: 'declined',
      signatureMode: 'synthetic-simulator',
    });
    const result = await f.request('/api/consent', {
      method: 'POST',
      headers,
      body: '{"documentId":"d","granted":false}',
    });
    expect(result.status).toBe(200);
    expect(f.service.consent).toHaveBeenCalledWith('server-only-session', {
      documentId: 'd',
      granted: false,
    });
  });

  it('refuses a consent change without a real boolean, and preserves service refusal', async () => {
    const f = fixture();
    const headers = await f.login();
    for (const body of [
      '{"documentId":"d"}',
      '{"documentId":"d","granted":"false"}',
      '{"documentId":"d","granted":0}',
      '{"documentId":"d","granted":false,"tenantId":"x"}',
    ]) {
      const result = await f.request('/api/consent', { method: 'POST', headers, body });
      expect(result.status).toBe(400);
    }
    expect(f.service.consent).not.toHaveBeenCalled();
    vi.mocked(f.service.consent).mockRejectedValueOnce(
      Object.assign(new Error('private payload'), { code: 'refused' }),
    );
    const refused = await f.request('/api/consent', {
      method: 'POST',
      headers,
      body: '{"documentId":"d","granted":true}',
    });
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain('private payload');
  });

  it('passes only validated business DTOs to the server-bound session', async () => {
    const f = fixture();
    const headers = await f.login();
    const body = {
      requestId: 'retry-1',
      collectionConsent: false,
      contactEmail: 'synthetic@example.invalid',
      documentText: 'synthetic',
      urgency: 'routine',
    };
    expect(
      (
        await f.request('/api/intake', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(200);
    expect(f.service.submit).toHaveBeenCalledWith('server-only-session', body);
    expect(
      (
        await f.request('/api/intake', {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...body, tenantId: 'victim', grants: [] }),
        })
      ).status,
    ).toBe(400);
    expect(f.service.submit).toHaveBeenCalledTimes(1);
  });
  it('refuses non-string or inexact urgency without coercion or a service call', async () => {
    const f = fixture();
    const headers = await f.login();
    for (const urgency of [
      ['routine'],
      ['emergency'],
      { value: 'routine' },
      {},
      null,
      1,
      'ROUTINE',
    ]) {
      const response = await f.request('/api/intake', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requestId: 'retry-1',
          collectionConsent: false,
          contactEmail: 'synthetic@example.invalid',
          documentText: 'synthetic',
          urgency,
        }),
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        'invalid-request',
      );
    }
    expect(f.service.submit).not.toHaveBeenCalled();
  });
  it('rechecks session revocation before readback', async () => {
    const f = fixture();
    const headers = await f.login();
    f.status.mockRejectedValueOnce(
      Object.assign(new Error('sensitive detail'), { code: 'unauthorized' }),
    );
    const response = await f.request('/api/audit', { headers });
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('sensitive detail');
    expect(f.service.audit).not.toHaveBeenCalled();
  });
  // what_bug_this_catches: a session-level refused looked like a refusal of the intake itself.
  it('gives a session-level refusal its own code before any operation runs', async () => {
    const { request, service, status, login } = fixture();
    const headers = await login();
    status.mockRejectedValueOnce(Object.assign(new Error('private payload'), { code: 'refused' }));
    const result = await request('/api/intake', { method: 'POST', headers, body: '{}' });
    expect(result.status).toBe(403);
    expect(await result.text()).toBe(
      '{"error":{"code":"session-refused","message":"The staff session was refused."}}',
    );
    expect(service.submit).not.toHaveBeenCalled();
  });

  it('requires an exact positive version for signing and preserves domain refusal', async () => {
    const f = fixture();
    const headers = await f.login();
    for (const expectedVersion of [0, -1, 1.5, '1']) {
      expect(
        (
          await f.request('/api/sign', {
            method: 'POST',
            headers,
            body: JSON.stringify({ documentId: 'd', expectedVersion }),
          })
        ).status,
      ).toBe(400);
    }
    vi.mocked(f.service.sign).mockRejectedValueOnce(
      Object.assign(new Error('private payload'), { code: 'refused' }),
    );
    const response = await f.request('/api/sign', {
      method: 'POST',
      headers,
      body: '{"documentId":"d","expectedVersion":1}',
    });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('private payload');
    expect(f.service.sign).toHaveBeenCalledTimes(1);
  });
  it('refuses malformed, oversized and non-JSON requests', async () => {
    const f = fixture();
    const headers = await f.login();
    expect((await f.request('/api/file', { method: 'POST', headers, body: '{' })).status).toBe(400);
    expect(
      (
        await f.request('/api/file', {
          method: 'POST',
          headers,
          body: 'x'.repeat(65537),
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await f.request('/api/file', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'text/plain' },
          body: '{}',
        })
      ).status,
    ).toBe(415);
    expect(f.service.file).not.toHaveBeenCalled();
  });
});

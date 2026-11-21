import { createServer, type Server } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';

import { createStaffHttp } from './http.js';
import type { NativeStaffJourneyOptions, StaffJourneyService } from './staff-journey.js';
import type { SyntheticMinioOptions } from '../../../adapters/minio/src/blob-store.js';

export interface LocalStaffOptions {
  readonly port: number;
  readonly sessionId: string;
  readonly webRoot: string;
  readonly service: StaffJourneyService;
}

const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** Fixed built assets only; never serve a checkout, credentials, source or private artifacts. */
export function staffAssets(webRoot: string): (pathname: string) => Promise<Response> {
  const base = resolve(webRoot);
  return async (pathname) => {
    if (pathname !== '/' && !/^\/assets\/[a-zA-Z0-9_-]+\.(?:js|css|svg)$/.test(pathname)) {
      return new Response('Not found', { status: 404 });
    }
    const file = resolve(base, pathname === '/' ? 'index.html' : pathname.slice(1));
    if (!file.startsWith(base + sep)) return new Response('Not found', { status: 404 });
    try {
      const actualBase = await realpath(base);
      const actualFile = await realpath(file);
      if (!actualFile.startsWith(actualBase + sep))
        return new Response('Not found', { status: 404 });
      const data = await readFile(file);
      return new Response(new Uint8Array(data), {
        headers: {
          'content-type': contentTypes[extname(file)] ?? 'application/octet-stream',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy':
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        },
      });
    } catch {
      return new Response('App assets unavailable. Build the staff web app first.', {
        status: 503,
      });
    }
  };
}

/** This is the only listener operation, called explicitly after runtime/port admission. */
export function startLocalStaffApplication(
  options: LocalStaffOptions,
  beforeListen?: (server: Server) => void,
) {
  if (!Number.isInteger(options.port) || options.port < 20000 || options.port > 29999) {
    throw new Error('An explicitly assigned agent-ports port is required.');
  }
  const origin = `http://127.0.0.1:${options.port}`;
  const handle = createStaffHttp({
    ...options,
    origin,
    asset: staffAssets(options.webRoot),
  });
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      if (incoming.socket.remoteAddress !== '127.0.0.1') {
        outgoing.writeHead(403);
        outgoing.end('Loopback only');
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of incoming) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        size += bytes.length;
        if (size > 65_536) {
          outgoing.writeHead(413);
          outgoing.end('Request too large');
          return;
        }
        chunks.push(bytes);
      }
      const method = incoming.method ?? 'GET';
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const target = incoming.url ?? '/';
      if (!target.startsWith('/') || target.startsWith('//')) {
        outgoing.writeHead(400);
        outgoing.end('Invalid request target');
        return;
      }
      const request = new Request(origin + target, {
        method,
        headers,
        ...(method === 'GET' || method === 'HEAD'
          ? {}
          : { body: Buffer.concat(chunks).toString('utf8') }),
      });
      const response = await handle(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    })().catch(() => {
      if (!outgoing.headersSent)
        outgoing.writeHead(503, {
          'content-type': 'text/plain',
          'cache-control': 'no-store',
        });
      outgoing.end('Request could not be confirmed.');
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 40;
  beforeListen?.(server);
  return server.listen(options.port, '127.0.0.1');
}

/** Reconciliation point for real module-owned persistence/session bindings. No fallback storage. */
export async function startBoundLocalStaffApplication(
  bindings: Omit<NativeStaffJourneyOptions, 'blobStorage'> & {
    readonly objectStore: SyntheticMinioOptions;
  },
  options: Omit<LocalStaffOptions, 'service'>,
) {
  const [native, adapter] = await Promise.all([
    import('./staff-journey.js'),
    import('../../../adapters/minio/src/blob-store.js'),
  ]);
  const dependencies = native.createNativeStaffJourneyDependencies({
    pool: bindings.pool,
    tenantForSession: bindings.tenantForSession,
    scenarioForSession: bindings.scenarioForSession,
    now: bindings.now,
    blobStorage: (tenantId) => adapter.createMinioBlobStorage(bindings.objectStore, tenantId),
  });
  return new Promise<Server>((resolve, reject) => {
    let cleanup = () => {};
    try {
      startLocalStaffApplication(
        { ...options, service: native.createStaffJourneyService(dependencies) },
        (server) => {
          const onListening = () => {
            cleanup();
            resolve(server);
          };
          const onError = (error: Error) => {
            cleanup();
            reject(error);
          };
          cleanup = () => {
            server.off('listening', onListening);
            server.off('error', onError);
          };
          // Register before listen(), including a synchronous event or bind failure.
          server.once('error', onError);
          server.once('listening', onListening);
        },
      );
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

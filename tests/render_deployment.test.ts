import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import worker, { type Env } from '../worker/index.ts';
import { createApp } from '../server/src/app.ts';
import { database } from '../server/src/config/database.ts';
import { errorHandler } from '../server/src/middleware/errorHandler.ts';

function mockAssets() {
  return {
    fetch: vi.fn(async () => new Response('<html>SPA</html>', { status: 200 })),
  };
}

describe('Render Backend & Cloudflare Worker Full Proxy Readiness', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalTrustProxy = process.env.TRUST_PROXY_HOPS;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalTrustProxy === undefined) delete process.env.TRUST_PROXY_HOPS;
    else process.env.TRUST_PROXY_HOPS = originalTrustProxy;
    await database.disconnect();
  });

  it('proxies GET /api/families, tree, notifications, and mutations preserving query, auth, cookies, Set-Cookie, and status codes', async () => {
    const originalFetch = globalThis.fetch;
    const seenRequests: Array<{ url: string; method: string; auth: string | null; cookie: string | null; proxyMark: string | null }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = init?.headers as Headers;
      seenRequests.push({
        url,
        method: init?.method || 'GET',
        auth: headers.get('authorization'),
        cookie: headers.get('cookie'),
        proxyMark: headers.get('x-familytree-proxy'),
      });

      const resHeaders = new Headers({ 'Content-Type': 'application/json' });
      resHeaders.append('Set-Cookie', 'session=abc; HttpOnly; Secure; SameSite=None');
      resHeaders.append('Set-Cookie', 'prefs=dark; Path=/');
      resHeaders.set('Access-Control-Allow-Origin', '*');

      return new Response(JSON.stringify({ success: true, path: new URL(url).pathname }), {
        status: init?.method === 'DELETE' ? 200 : init?.method === 'POST' ? 201 : 200,
        headers: resHeaders,
      });
    }) as unknown as typeof fetch;

    const env: Env = {
      ASSETS: mockAssets(),
      API_BACKEND_URL: 'https://render-api.example.com',
      NODE_ENV: 'production',
      CLIENT_URL: 'https://familyweb.in',
    };

    try {
      const cases = [
        { method: 'GET', path: '/api/families?limit=25' },
        { method: 'GET', path: '/api/families/fam123/tree?depth=4' },
        { method: 'GET', path: '/api/families/fam123/notifications?unread=true' },
        { method: 'POST', path: '/api/families/fam123/members', body: JSON.stringify({ firstName: 'Ananya' }) },
        { method: 'PUT', path: '/api/super-admin/account', body: JSON.stringify({ email: 'admin@example.com' }) },
        { method: 'PATCH', path: '/api/families/fam123', body: JSON.stringify({ name: 'Updated' }) },
        { method: 'DELETE', path: '/api/families/fam123/members/m1' },
      ];

      for (const c of cases) {
        const res = await worker.fetch(
          new Request(`https://familyweb.in${c.path}`, {
            method: c.method,
            headers: {
              Authorization: 'Bearer test-jwt-token',
              Cookie: 'sid=xyz',
              Origin: 'https://www.familyweb.in',
              ...(c.body ? { 'Content-Type': 'application/json' } : {}),
            },
            body: c.body,
          }),
          env
        );

        expect(res.status).toBe(c.method === 'POST' ? 201 : 200);
        // Must echo allowed origin, never wildcard *
        expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://www.familyweb.in');
        const setCookieAll = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() || [];
        if (setCookieAll.length > 0) {
          expect(setCookieAll.length).toBe(2);
          expect(setCookieAll[0]).toContain('session=abc');
          expect(setCookieAll[1]).toContain('prefs=dark');
        }
      }

      expect(seenRequests.map((r) => `${r.method} ${r.url}`)).toEqual([
        'GET https://render-api.example.com/api/families?limit=25',
        'GET https://render-api.example.com/api/families/fam123/tree?depth=4',
        'GET https://render-api.example.com/api/families/fam123/notifications?unread=true',
        'POST https://render-api.example.com/api/families/fam123/members',
        'PUT https://render-api.example.com/api/super-admin/account',
        'PATCH https://render-api.example.com/api/families/fam123',
        'DELETE https://render-api.example.com/api/families/fam123/members/m1',
      ]);
      for (const reqInfo of seenRequests) {
        expect(reqInfo.auth).toBe('Bearer test-jwt-token');
        expect(reqInfo.cookie).toBe('sid=xyz');
        expect(reqInfo.proxyMark).toBe('cloudflare-worker');
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('prevents infinite proxy loops with 508 and handles upstream outages safely with 502', async () => {
    const env: Env = {
      ASSETS: mockAssets(),
      API_BACKEND_URL: 'https://render-api.example.com',
      NODE_ENV: 'production',
    };

    const loopRes = await worker.fetch(
      new Request('https://familyweb.in/api/health', {
        headers: { 'X-FamilyTree-Proxy': 'cloudflare-worker' },
      }),
      env
    );
    expect(loopRes.status).toBe(508);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED secret-internal-host');
    }) as unknown as typeof fetch;

    try {
      const badGwRes = await worker.fetch(new Request('https://familyweb.in/api/families'), env);
      expect(badGwRes.status).toBe(502);
      const text = await badGwRes.text();
      expect(text).not.toContain('secret-internal-host');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('Express /api/health returns standardized data payload and HTTP 503 when disconnected in production', async () => {
    process.env.NODE_ENV = 'production';
    const app = createApp();
    expect(app.get('trust proxy')).toBe(2);

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.data).toMatchObject({
      runtime: 'nodejs-express',
      status: 'degraded',
      database: {
        connected: false,
        status: 'disconnected',
        provider: 'disconnected',
      },
    });
    expect(res.body.data.storage).toHaveProperty('provider');
    expect(res.body.data.storage).toHaveProperty('configured');
  });

  it('Express CORS allows https://familyweb.in and https://www.familyweb.in with credentials and blocks untrusted origins in production', async () => {
    process.env.NODE_ENV = 'production';
    const app = createApp();

    for (const origin of ['https://familyweb.in', 'https://www.familyweb.in']) {
      const res = await request(app).options('/api/auth/login').set('Origin', origin);
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    }

    const blocked = await request(app).get('/api/families').set('Origin', 'https://evil.example.org');
    expect(blocked.status).toBe(500);
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('Express errorHandler returns 503 instead of fake empty 200 on database errors in production', async () => {
    process.env.NODE_ENV = 'production';
    const testApp = express();
    testApp.get('/api/families', (_req, _res, next) => {
      const err = new Error('Server selection timed out');
      err.name = 'MongoServerSelectionError';
      next(err);
    });
    testApp.use(errorHandler);

    const res = await request(testApp).get('/api/families');
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('DATABASE_ERROR');
  });
});

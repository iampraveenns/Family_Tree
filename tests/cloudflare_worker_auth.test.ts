import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import worker, { type Env } from '../worker/index.ts';
import { SuperAdminCredential } from '../server/src/models/SuperAdminCredential.ts';
import { CustomerTenant } from '../server/src/models/CustomerTenant.ts';
import { User } from '../server/src/models/User.ts';
import { Family } from '../server/src/models/Family.ts';

const TEST_JWT_SECRET = 'cf-worker-test-jwt-secret-value-at-least-32-chars-long';

function createMockAssets(label = 'SPA_INDEX') {
  return {
    fetch: vi.fn(async (req: Request | string) => {
      const url = typeof req === 'string' ? req : req.url;
      return new Response(`<html><body>${label}:${url}</body></html>`, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }),
  };
}

describe('Cloudflare Worker API & Auth Entrypoint', () => {
  let mongod: MongoMemoryServer;
  let mongoUri: string;
  let testFamilyId: Types.ObjectId;

  const adminPass = 'AdminPass!2026';
  const viewerPass = 'ViewerPass!2026';
  const masterPass = 'MasterPass!2026';

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ instance: { dbName: 'cf_worker_test' } });
    mongoUri = mongod.getUri();
    await mongoose.connect(mongoUri);

    const family = await Family.create({
      name: 'FamilyWeb Heritage Tree',
      description: 'Test tree for Cloudflare Worker auth',
      motto: 'Connected across generations',
      createdBy: new Types.ObjectId(),
    });
    testFamilyId = family._id as Types.ObjectId;

    await SuperAdminCredential.create({
      singletonKey: 'MASTER_ADMIN',
      email: 'familyroots@masterlogin.com',
      passwordHash: await bcrypt.hash(masterPass, 10),
    });

    await CustomerTenant.create({
      customerId: 'CUST-9001',
      customerName: 'Selvaraj Admin',
      customerEmail: 'cust9001@example.com',
      adminCode: 'ADM-9001',
      adminEmail: 'adm-9001@familyroots.heritage',
      adminPasswordHash: await bcrypt.hash(adminPass, 10),
      viewerLoginCode: 'VIEW-9001',
      viewerPasswordHash: await bcrypt.hash(viewerPass, 10),
      familyTreeName: 'FamilyWeb Heritage Tree',
      familyTreeId: testFamilyId,
    });

    await mongoose.disconnect();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
  });

  function baseEnv(overrides: Partial<Env> = {}): Env {
    return {
      ASSETS: createMockAssets(),
      MONGODB_URI: mongoUri,
      JWT_SECRET: TEST_JWT_SECRET,
      NODE_ENV: 'production',
      CLIENT_URL: 'https://familyweb.in',
      ...overrides,
    };
  }

  it('serves non-API SPA routes via ASSETS binding', async () => {
    const env = baseEnv();
    const res = await worker.fetch(new Request('https://familyweb.in/family/tree'), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('SPA_INDEX');
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
  });

  it('serves SPA HTML for browser GET /access/masteradmin while routing POST to API handler', async () => {
    const env = baseEnv();
    const htmlRes = await worker.fetch(
      new Request('https://familyweb.in/access/masteradmin', {
        method: 'GET',
        headers: { Accept: 'text/html' },
      }),
      env
    );
    expect(htmlRes.status).toBe(200);
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);

    const postRes = await worker.fetch(
      new Request('https://familyweb.in/access/masteradmin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: 'FamilyRoots@masterlogin.com', password: masterPass }),
      }),
      env
    );
    expect(postRes.status).toBe(200);
    const json = (await postRes.json()) as any;
    expect(json.success).toBe(true);
    expect(json.data.user.role).toBe('SUPER_ADMIN');

    for (const legacyAlias of [
      'superadmin@familyroots.heritage',
      'superadmin',
      'masteradmin@familyroots.heritage',
      'masteradmin',
      'master',
    ]) {
      const legacyRes = await worker.fetch(
        new Request('https://familyweb.in/access/masteradmin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ email: legacyAlias, password: masterPass }),
        }),
        env
      );
      expect(legacyRes.status).toBe(401);
    }
  });

  it('returns JSON 405 with Allow: POST when /api/auth/login receives GET', async () => {
    const res = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', { method: 'GET' }),
      baseEnv()
    );
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toContain('POST');
    const json = (await res.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('returns 503 JSON listing missing secrets when neither API_BACKEND_URL nor MongoDB/JWT secrets are configured', async () => {
    const res = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ADM-9001', password: adminPass }),
      }),
      {
        ASSETS: createMockAssets(),
        NODE_ENV: 'production',
      }
    );
    expect(res.status).toBe(503);
    const json = (await res.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error.message).toContain('MONGODB_URI');
    expect(json.error.message).toContain('JWT_SECRET');
  });

  it('returns 400 JSON on missing credentials or malformed JSON and blocks NoSQL operator objects', async () => {
    const env = baseEnv();
    const badJsonRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad json',
      }),
      env
    );
    expect(badJsonRes.status).toBe(400);

    const operatorInjectionRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: { $gt: '' }, password: { $ne: null } }),
      }),
      env
    );
    expect(operatorInjectionRes.status).toBe(400);
    const json = (await operatorInjectionRes.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error.code).toBe('VALIDATION_ERROR');
  });

  it('authenticates Admin code + password, rejects bad password with 401, and issues Node-compatible JWT', async () => {
    const env = baseEnv();

    const wrongRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ADM-9001', password: 'WrongPassword!' }),
      }),
      env
    );
    expect(wrongRes.status).toBe(401);
    const wrongJson = (await wrongRes.json()) as any;
    expect(wrongJson.success).toBe(false);

    const okRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://familyweb.in' },
        body: JSON.stringify({ email: 'adm-9001', password: adminPass }),
      }),
      env
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe('https://familyweb.in');

    const okJson = (await okRes.json()) as any;
    expect(okJson.success).toBe(true);
    expect(okJson.data.user.role).toBe('ADMIN');
    expect(okJson.data.user.familyTreeId).toBe(testFamilyId.toString());
    expect(okJson.data.accessToken).toBeTruthy();
    expect(okJson.data.refreshToken).toBeTruthy();

    // Verify JWT signed with Web Crypto validates cleanly with Node jsonwebtoken
    const decoded = jwt.verify(okJson.data.accessToken, TEST_JWT_SECRET) as { sub: string; email: string };
    expect(decoded.email).toBe('adm-9001@familyroots.heritage');
    expect(decoded.sub).toBe(okJson.data.user.id);

    // Verify /api/auth/me works with the Worker-issued Bearer token
    const meRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/me', {
        method: 'GET',
        headers: { Authorization: `Bearer ${okJson.data.accessToken}` },
      }),
      env
    );
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as any;
    expect(meJson.data.user.role).toBe('ADMIN');

    // Verify refresh rotation works and old token is revoked
    const refreshRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: okJson.data.refreshToken }),
      }),
      env
    );
    expect(refreshRes.status).toBe(200);
    const refreshJson = (await refreshRes.json()) as any;
    expect(refreshJson.data.accessToken).toBeTruthy();
    expect(refreshJson.data.refreshToken).not.toBe(okJson.data.refreshToken);

    const reusedRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: okJson.data.refreshToken }),
      }),
      env
    );
    expect(reusedRes.status).toBe(401);

    // Verify logout returns 200
    const logoutRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: refreshJson.data.refreshToken }),
      }),
      env
    );
    expect(logoutRes.status).toBe(200);
  });

  it('authenticates Shared Viewer code + password and reports healthy status on /api/health', async () => {
    const env = baseEnv();
    const res = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'VIEW-9001', password: viewerPass }),
      }),
      env
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.data.user.role).toBe('VIEWER');
    expect(json.data.user.familyTreeId).toBe(testFamilyId.toString());

    const healthRes = await worker.fetch(new Request('https://familyweb.in/api/health'), env);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as any;
    expect(healthJson.data.database.connected).toBe(true);
    expect(healthJson.data.authConfigured).toBe(true);
  });

  it('proxies POST /api/auth/login to API_BACKEND_URL when configured', async () => {
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = typeof input === 'string' ? input : input.toString();
      expect(target).toBe('https://backend.example.com/api/auth/login');
      expect(init?.method).toBe('POST');
      const headers = init?.headers as Headers;
      expect(headers.get('X-Forwarded-Host')).toBe('familyweb.in');
      return new Response(
        JSON.stringify({ success: true, message: 'Login successful', data: { accessToken: 'proxied-token' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      const res = await worker.fetch(
        new Request('https://familyweb.in/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://familyweb.in' },
          body: JSON.stringify({ email: 'ADM-9001', password: adminPass }),
        }),
        {
          ASSETS: createMockAssets(),
          API_BACKEND_URL: 'https://backend.example.com',
          NODE_ENV: 'production',
          CLIENT_URL: 'https://familyweb.in',
        }
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.data.accessToken).toBe('proxied-token');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects private/loopback API_BACKEND_URL in production and confirms demo-session is disabled', async () => {
    const blockedRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', { method: 'POST' }),
      {
        ASSETS: createMockAssets(),
        API_BACKEND_URL: 'http://127.0.0.1:3000',
        NODE_ENV: 'production',
      }
    );
    expect(blockedRes.status).toBe(500);

    const demoRes = await worker.fetch(
      new Request('https://familyweb.in/api/auth/demo-session?role=admin'),
      baseEnv()
    );
    expect(demoRes.status).toBe(403);
  });

  it('rejects expired or invalid SESSION_SECRET alias check cleanly', async () => {
    const res = await worker.fetch(
      new Request('https://familyweb.in/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ADM-9001', password: adminPass }),
      }),
      {
        ASSETS: createMockAssets(),
        MONGODB_URI: mongoUri,
        SESSION_SECRET: 'short',
        NODE_ENV: 'production',
      }
    );
    expect(res.status).toBe(503);
    expect(await User.countDocuments({})).toBeGreaterThanOrEqual(0);
  });
});

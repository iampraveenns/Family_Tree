import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { createApp } from '../server/src/app.ts';
import { database } from '../server/src/config/database.ts';
import { config, parseEnv, validateJwtSecret } from '../server/src/config/index.ts';
import { superAdminCredentialRepository } from '../server/src/repositories/superAdminCredentialRepository.ts';
import { customerTenantRepository } from '../server/src/repositories/customerTenantRepository.ts';
import { SecurityUtils } from '../server/src/utils/security.ts';
import { createAuthLimiter } from '../server/src/middleware/rateLimiter.ts';
import { Role, UserStatus, MemoryType, MemoryVisibility } from '../server/src/constants/index.ts';
import { User } from '../server/src/models/User.ts';
import { Family } from '../server/src/models/Family.ts';
import { FamilyMembership } from '../server/src/models/FamilyMembership.ts';
import { Memory } from '../server/src/models/Memory.ts';
import { Media } from '../server/src/models/Media.ts';
import { getMediaStorageService } from '../server/src/services/storage/MediaStorageService.ts';

const app = createApp();

describe('Phase 1: Production Security Fixes Verification Suite', () => {
  const TEST_CUST_ID = 'CUST-SEC-9901';
  const TEST_ADMIN_CODE = 'ADM-SEC-9901';
  const TEST_VIEWER_CODE = 'VIEW-SEC-9901';
  const TEST_ADMIN_PASS = 'SecAdminTest!2026';
  const TEST_VIEWER_PASS = 'SecViewerTest!2026';

  const TEST_CUST_B_ID = 'CUST-SEC-9902';
  const TEST_ADMIN_B_CODE = 'ADM-SEC-9902';
  const TEST_VIEWER_B_CODE = 'VIEW-SEC-9902';
  const TEST_ADMIN_B_PASS = 'SecAdminBTest!2026';

  let masterAdminToken: string;
  let customerAdminToken: string;
  let customerAdminBToken: string;
  let viewerToken: string;

  let customerAdminUserId: string;
  let familyAId: string;
  let familyBId: string;
  let mediaAId: string;
  let validSignedStreamUrl: string;
  let validSignedThumbUrl: string;

  beforeAll(async () => {
    await database.connect();

    // Ensure Super Admin credential & user exist in test MongoDB
    const superEmail = 'familyroots@masterlogin.com';
    const superHash = await SecurityUtils.hashPassword('FamilyRoots@masterlogin.com');
    await superAdminCredentialRepository.upsertCredentials(superEmail, superHash);

    let superUser = await User.findOne({ role: Role.SUPER_ADMIN });
    if (!superUser) {
      superUser = await User.create({
        email: superEmail,
        passwordHash: superHash,
        displayName: 'Platform Master Admin',
        role: Role.SUPER_ADMIN,
        status: UserStatus.ACTIVE,
      });
    }
    masterAdminToken = SecurityUtils.generateAccessToken(superUser);

    // Clean up any leftover test records
    await customerTenantRepository.deleteByCustomerId(TEST_CUST_ID);
    await customerTenantRepository.deleteByCustomerId(TEST_CUST_B_ID);

    // Provision Test Customer A via authenticated Master Admin API
    const createCustA = await request(app)
      .post('/api/super-admin/customers')
      .set('Authorization', `Bearer ${masterAdminToken}`)
      .send({
        customer_id: TEST_CUST_ID,
        customer_name: 'Security Test Family A',
        customer_email: 'sec-admin-a@example.test',
        customer_mobile: '+15550009901',
        admin_code: TEST_ADMIN_CODE,
        admin_password: TEST_ADMIN_PASS,
        viewer_login_code: TEST_VIEWER_CODE,
        viewer_password: TEST_VIEWER_PASS,
        family_tree_name: 'Security Vault A',
      });
    expect(createCustA.status).toBe(201);
    familyAId = createCustA.body.data.family_tree_id;

    // Provision Test Customer B via authenticated Master Admin API
    const createCustB = await request(app)
      .post('/api/super-admin/customers')
      .set('Authorization', `Bearer ${masterAdminToken}`)
      .send({
        customer_id: TEST_CUST_B_ID,
        customer_name: 'Security Test Family B',
        customer_email: 'sec-admin-b@example.test',
        customer_mobile: '+15550009902',
        admin_code: TEST_ADMIN_B_CODE,
        admin_password: TEST_ADMIN_B_PASS,
        viewer_login_code: TEST_VIEWER_B_CODE,
        viewer_password: 'SecViewerBTest!2026',
        family_tree_name: 'Security Vault B',
      });
    expect(createCustB.status).toBe(201);
    familyBId = createCustB.body.data.family_tree_id;

    // Login as Customer Admin A (legitimate Tier 2 login)
    const adminALogin = await request(app).post('/api/auth/login').send({
      email: TEST_ADMIN_CODE,
      password: TEST_ADMIN_PASS,
    });
    expect(adminALogin.status).toBe(200);
    customerAdminToken = adminALogin.body.data.accessToken;
    customerAdminUserId = adminALogin.body.data.user.id;

    // Login as Customer Admin B
    const adminBLogin = await request(app).post('/api/auth/login').send({
      email: TEST_ADMIN_B_CODE,
      password: TEST_ADMIN_B_PASS,
    });
    expect(adminBLogin.status).toBe(200);
    customerAdminBToken = adminBLogin.body.data.accessToken;

    // Login as Shared Viewer A (legitimate Tier 3 login)
    const viewerALogin = await request(app).post('/api/auth/login').send({
      email: TEST_VIEWER_CODE,
      password: TEST_VIEWER_PASS,
    });
    expect(viewerALogin.status).toBe(200);
    viewerToken = viewerALogin.body.data.accessToken;

    // Create a Memory and Media record in Family A to test media authorization
    const memoryA = await Memory.create({
      familyId: new Types.ObjectId(familyAId),
      title: 'Private Heritage Photo',
      description: 'Confidential family heirloom',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.FAMILY,
      createdBy: new Types.ObjectId(customerAdminUserId),
    });

    const tinyPngBase64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

    const mediaA = await Media.create({
      familyId: new Types.ObjectId(familyAId),
      memoryId: memoryA._id,
      uploadedBy: new Types.ObjectId(customerAdminUserId),
      originalFileName: 'heirloom.png',
      storageKey: tinyPngBase64,
      thumbnailStorageKey: tinyPngBase64,
      mimeType: 'image/png',
      fileSize: 68,
      sha256Checksum: 'sec_test_checksum_a',
      visibility: MemoryVisibility.FAMILY,
    });
    mediaAId = mediaA._id.toString();

    const storageService = getMediaStorageService();
    validSignedStreamUrl = storageService.generateSignedUrl(mediaAId, { isThumbnail: false });
    validSignedThumbUrl = storageService.generateSignedUrl(mediaAId, { isThumbnail: true });
  });

  afterAll(async () => {
    await customerTenantRepository.deleteByCustomerId(TEST_CUST_ID);
    await customerTenantRepository.deleteByCustomerId(TEST_CUST_B_ID);
    await database.disconnect();
  });

  describe('1. Removal of Default Unauthenticated Fallback', () => {
    it('rejects unauthenticated requests across all protected routes with 401', async () => {
      const protectedChecks = [
        request(app).get('/api/auth/me'),
        request(app).get('/api/families'),
        request(app).post('/api/families').send({ name: 'Unauthorized Family' }),
        request(app).get(`/api/families/${familyAId}`),
        request(app).get(`/api/families/${familyAId}/tree`),
        request(app).get(`/api/families/${familyAId}/members`),
        request(app).post(`/api/families/${familyAId}/members`).send({ firstName: 'Sneaky', lastName: 'User' }),
        request(app).get(`/api/families/${familyAId}/relationships`),
        request(app).get(`/api/families/${familyAId}/branches`),
        request(app).get('/api/super-admin/customers'),
        request(app).get('/api/master-admin/customers'),
        request(app).get('/api/super-admin/stats'),
        request(app).get('/api/super-admin/account'),
      ];

      const responses = await Promise.all(protectedChecks);
      for (const res of responses) {
        expect(res.status).toBe(401);
      }
    });

    it('never falls back to an active user even if NODE_ENV is development or production', async () => {
      const originalNodeEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'development';
        const devRes = await request(app).get('/api/auth/me');
        expect(devRes.status).toBe(401);

        process.env.NODE_ENV = 'production';
        const prodRes = await request(app).get('/api/auth/me');
        expect(prodRes.status).toBe(401);
      } finally {
        process.env.NODE_ENV = originalNodeEnv;
      }
    });
  });

  describe('2. Removal of Hardcoded Token Prefix Bypasses', () => {
    it('rejects master_admin_* and superadmin_* forged Bearer tokens with 401', async () => {
      const forgedTokens = [
        'master_admin_bypass_token',
        'master_admin_123456',
        'superadmin_bypass_token',
        'superadmin_anything',
      ];

      for (const token of forgedTokens) {
        const resMe = await request(app)
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${token}`);
        expect(resMe.status).toBe(401);

        const resCustomers = await request(app)
          .get('/api/super-admin/customers')
          .set('Authorization', `Bearer ${token}`);
        expect(resCustomers.status).toBe(401);

        const resMaster = await request(app)
          .get('/api/master-admin/customers')
          .set('Authorization', `Bearer ${token}`);
        expect(resMaster.status).toBe(401);
      }
    });
  });

  describe('3 & 9. SUPER_ADMIN Role Verification & Blocking Regular Admin/Viewer Access', () => {
    it('allows verified SUPER_ADMIN to access /api/super-admin/* and /api/master-admin/*', async () => {
      const res1 = await request(app)
        .get('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterAdminToken}`);
      expect(res1.status).toBe(200);
      expect(res1.body.success).toBe(true);

      const res2 = await request(app)
        .get('/api/master-admin/customers')
        .set('Authorization', `Bearer ${masterAdminToken}`);
      expect(res2.status).toBe(200);

      const res3 = await request(app)
        .get('/api/super-admin/stats')
        .set('Authorization', `Bearer ${masterAdminToken}`);
      expect(res3.status).toBe(200);

      const res4 = await request(app)
        .get('/api/master-admin/account')
        .set('Authorization', `Bearer ${masterAdminToken}`);
      expect(res4.status).toBe(200);
    });

    it('rejects regular Customer Admin from all /api/super-admin/* and /api/master-admin/* endpoints with 403', async () => {
      const endpoints = [
        request(app).get('/api/super-admin/customers'),
        request(app).post('/api/super-admin/customers').send({ customer_name: 'Hacked' }),
        request(app).put(`/api/super-admin/customers/${TEST_CUST_ID}`).send({ customer_name: 'Hacked' }),
        request(app).delete(`/api/super-admin/customers/${TEST_CUST_ID}`),
        request(app).get('/api/super-admin/stats'),
        request(app).get('/api/super-admin/account'),
        request(app).put('/api/super-admin/account').send({ email: 'attacker@evil.test' }),
        request(app).post('/api/super-admin/impersonate').send({ customerId: TEST_CUST_B_ID }),
        request(app).get('/api/master-admin/customers'),
        request(app).get('/api/master-admin/stats'),
        request(app).post('/api/master-admin/impersonate').send({ customerId: TEST_CUST_B_ID }),
      ];

      for (const reqBuilder of endpoints) {
        const res = await reqBuilder.set('Authorization', `Bearer ${customerAdminToken}`);
        expect(res.status).toBe(403);
      }
    });

    it('rejects Shared Viewer from all /api/super-admin/* and /api/master-admin/* endpoints with 403', async () => {
      const endpoints = [
        request(app).get('/api/super-admin/customers'),
        request(app).get('/api/master-admin/customers'),
        request(app).get('/api/super-admin/stats'),
        request(app).get('/api/super-admin/account'),
        request(app).post('/api/super-admin/impersonate').send({ customerId: TEST_CUST_A_OR_B() }),
      ];

      function TEST_CUST_A_OR_B() {
        return TEST_CUST_ID;
      }

      for (const reqBuilder of endpoints) {
        const res = await reqBuilder.set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(403);
      }
    });
  });

  describe('4. Public Demo-Session Endpoint Disabled in Production', () => {
    it('returns 403 Forbidden for GET and POST /api/auth/demo-session when NODE_ENV=production', async () => {
      const originalNodeEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';

        const getRes = await request(app).get('/api/auth/demo-session?role=admin');
        expect(getRes.status).toBe(403);

        const postRes = await request(app).post('/api/auth/demo-session').send({ role: 'ADMIN' });
        expect(postRes.status).toBe(403);

        const superRes = await request(app).get('/api/auth/demo-session?role=super_admin');
        expect(superRes.status).toBe(403);
      } finally {
        process.env.NODE_ENV = originalNodeEnv;
      }
    });

    it('blocks SUPER_ADMIN role on /api/auth/demo-session even outside production', async () => {
      const res = await request(app).get('/api/auth/demo-session?role=super_admin');
      expect(res.status).toBe(403);
    });
  });

  describe('5 & 6. Strong Production JWT_SECRET Enforcement & No Hardcoded Default Password Bypasses', () => {
    it('rejects missing, short, or weak/default JWT_SECRET in production', () => {
      expect(() => validateJwtSecret(undefined, 'production')).toThrow(/JWT_SECRET/);
      expect(() => validateJwtSecret('', 'production')).toThrow(/JWT_SECRET/);
      expect(() => validateJwtSecret('too-short-secret-123', 'production')).toThrow(/at least 32 characters/);
      expect(() =>
        validateJwtSecret('familyroots_jwt_development_secret_change_in_prod', 'production')
      ).toThrow(/default or placeholder/);
      expect(() =>
        parseEnv({
          NODE_ENV: 'production',
          JWT_SECRET: 'familyroots_jwt_development_secret_change_in_prod',
        })
      ).toThrow(/FATAL SECURITY ERROR/);
    });

    it('accepts a strong >=32 character JWT_SECRET in production and generates random non-prod secret', () => {
      const strongSecret = 'c9f4a8b2e7d1035f6a8c4e9b2d1f7a3c5e8b0d2f4a6c8e0b2d4f6a8c0e2b4d6f';
      expect(validateJwtSecret(strongSecret, 'production')).toBe(strongSecret);

      const devConfig = parseEnv({ NODE_ENV: 'development' });
      expect(devConfig.JWT_SECRET).toBeTruthy();
      expect(devConfig.JWT_SECRET.length).toBeGreaterThanOrEqual(64);
      expect(devConfig.JWT_SECRET).not.toBe('familyroots_jwt_development_secret_change_in_prod');
    });

    it('rejects legacy hardcoded fallback passwords and legacy emails/aliases for Master Admin, Customer Admin, and Viewer', async () => {
      const badMasterAttempts = [
        'SuperAdmin#2026',
        'MasterAdmin#2026',
        'MasterAdmin@2026',
        'masterlogin@2026',
        'wrongpass',
      ];
      for (const pwd of badMasterAttempts) {
        const res = await request(app)
          .post('/api/access/masteradmin')
          .send({ email: 'familyroots@masterlogin.com', password: pwd });
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).not.toContain('MasterAdmin@2026');
        expect(JSON.stringify(res.body)).not.toContain('masterlogin@2026');
      }

      const legacyMasterEmails = [
        'superadmin@familyroots.heritage',
        'superadmin',
        'masteradmin@familyroots.heritage',
        'masteradmin',
        'master',
      ];
      for (const legacyEmail of legacyMasterEmails) {
        const res = await request(app)
          .post('/api/access/masteradmin')
          .send({ email: legacyEmail, password: 'FamilyRoots@masterlogin.com' });
        expect(res.status).toBe(401);
      }

      // Valid single Master Admin account works case-insensitively on /api/access/masteradmin and /api/auth/login
      const validMasterRes = await request(app)
        .post('/api/access/masteradmin')
        .send({ email: 'FamilyRoots@masterlogin.com', password: 'FamilyRoots@masterlogin.com' });
      expect(validMasterRes.status).toBe(200);
      expect(validMasterRes.body?.data?.user?.role).toBe(Role.SUPER_ADMIN);

      const validLoginRes = await request(app)
        .post('/api/auth/login')
        .send({ email: 'FamilyRoots@masterlogin.com', password: 'FamilyRoots@masterlogin.com' });
      expect(validLoginRes.status).toBe(200);
      expect(validLoginRes.body?.data?.user?.role).toBe(Role.SUPER_ADMIN);

      const badAdminRes = await request(app).post('/api/auth/login').send({
        email: TEST_ADMIN_CODE,
        password: 'AdminPassword#2026',
      });
      expect(badAdminRes.status).toBe(401);

      const badAdminDefaultRes = await request(app).post('/api/auth/login').send({
        email: TEST_ADMIN_CODE,
        password: 'FamilyRoots#2026',
      });
      expect(badAdminDefaultRes.status).toBe(401);

      const badViewerRes = await request(app).post('/api/auth/login').send({
        email: TEST_VIEWER_CODE,
        password: 'Viewer#2026',
      });
      expect(badViewerRes.status).toBe(401);
    }, 15000);
  });

  describe('7. Authentication Rate Limiting Protection', () => {
    it('blocks repeated failed login attempts with 429 Too Many Requests', async () => {
      const limitedApp = express();
      limitedApp.use(express.json());
      limitedApp.post(
        '/api/auth/login',
        createAuthLimiter({ windowMs: 60_000, max: 3, skipInTest: false }),
        (_req, res) => {
          res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid credentials' } });
        }
      );

      for (let i = 0; i < 3; i++) {
        const r = await request(limitedApp).post('/api/auth/login').send({ email: 'test', password: 'wrong' });
        expect(r.status).toBe(401);
      }

      const blocked = await request(limitedApp).post('/api/auth/login').send({ email: 'test', password: 'wrong' });
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    });

    it('enforces authLimiter on live /api/auth/login when ENABLE_TEST_RATE_LIMIT=true', async () => {
      const prevFlag = process.env.ENABLE_TEST_RATE_LIMIT;
      process.env.ENABLE_TEST_RATE_LIMIT = 'true';
      try {
        let hitRateLimit = false;
        for (let i = 0; i < 20; i++) {
          const res = await request(app)
            .post('/api/auth/login')
            .set('X-Forwarded-For', '203.0.113.55')
            .send({ email: 'UNKNOWN-BRUTE-CODE', password: `wrong-attempt-${i}` });
          if (res.status === 429) {
            hitRateLimit = true;
            expect(res.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
            break;
          }
          expect(res.status).toBe(401);
        }
        expect(hitRateLimit).toBe(true);
      } finally {
        if (prevFlag === undefined) {
          delete process.env.ENABLE_TEST_RATE_LIMIT;
        } else {
          process.env.ENABLE_TEST_RATE_LIMIT = prevFlag;
        }
      }
    }, 20000);
  });

  describe('8. Invalid, Missing, Expired, and Revoked Token Rejection', () => {
    it('rejects malformed, wrong-secret, expired, and tokenVersion-mismatched JWTs with 401', async () => {
      // Malformed
      const resMalformed = await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer not.a.valid.jwt');
      expect(resMalformed.status).toBe(401);

      // Signed with wrong secret
      const wrongSecretToken = jwt.sign({ sub: customerAdminUserId, email: 'sec-admin-a@example.test' }, 'wrong-secret', {
        expiresIn: '15m',
      });
      const resWrongSecret = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${wrongSecretToken}`);
      expect(resWrongSecret.status).toBe(401);

      // Expired JWT
      const expiredToken = jwt.sign(
        { sub: customerAdminUserId, email: 'sec-admin-a@example.test', tokenVersion: 0 },
        config.JWT_SECRET,
        { expiresIn: '-10s' }
      );
      const resExpired = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${expiredToken}`);
      expect(resExpired.status).toBe(401);

      // Mismatched tokenVersion
      const staleVersionToken = jwt.sign(
        { sub: customerAdminUserId, email: 'sec-admin-a@example.test', tokenVersion: 999 },
        config.JWT_SECRET,
        { expiresIn: '15m' }
      );
      const resStaleVersion = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${staleVersionToken}`);
      expect(resStaleVersion.status).toBe(401);
    });
  });

  describe('10. Media Access Authentication & Authorization', () => {
    it('rejects unauthenticated media stream and thumbnail requests without valid signed URL (401)', async () => {
      const streamRes = await request(app).get(`/api/media/${mediaAId}/stream`);
      expect(streamRes.status).toBe(401);

      const thumbRes = await request(app).get(`/api/media/${mediaAId}/thumbnail`);
      expect(thumbRes.status).toBe(401);

      const metaRes = await request(app).get(`/api/media/${mediaAId}`);
      expect(metaRes.status).toBe(401);

      const accessRes = await request(app).get(`/api/media/${mediaAId}/access`);
      expect(accessRes.status).toBe(401);
    });

    it('rejects tampered or expired signed media URLs with 401', async () => {
      const tamperedRes = await request(app).get(
        `/api/media/${mediaAId}/stream?token=deadbeef0000&expires=${Math.floor(Date.now() / 1000) + 3600}`
      );
      expect(tamperedRes.status).toBe(401);

      const expiredUrl = getMediaStorageService().generateSignedUrl(mediaAId, {
        expiresInSeconds: -60,
        isThumbnail: false,
      });
      const expiredRes = await request(app).get(expiredUrl);
      expect(expiredRes.status).toBe(401);
    });

    it('rejects authenticated users from another family (Family B) accessing Family A media with 403', async () => {
      const streamRes = await request(app)
        .get(`/api/media/${mediaAId}/stream`)
        .set('Authorization', `Bearer ${customerAdminBToken}`);
      expect(streamRes.status).toBe(403);

      const metaRes = await request(app)
        .get(`/api/media/${mediaAId}`)
        .set('Authorization', `Bearer ${customerAdminBToken}`);
      expect(metaRes.status).toBe(403);

      const accessRes = await request(app)
        .get(`/api/media/${mediaAId}/access`)
        .set('Authorization', `Bearer ${customerAdminBToken}`);
      expect(accessRes.status).toBe(403);
    });

    it('allows authorized Family A members (Admin & Viewer) and valid signed URLs to stream media (200)', async () => {
      const adminStream = await request(app)
        .get(`/api/media/${mediaAId}/stream`)
        .set('Authorization', `Bearer ${customerAdminToken}`);
      expect(adminStream.status).toBe(200);

      const viewerStream = await request(app)
        .get(`/api/media/${mediaAId}/stream`)
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(viewerStream.status).toBe(200);

      const signedStream = await request(app).get(validSignedStreamUrl);
      expect(signedStream.status).toBe(200);

      const signedThumb = await request(app).get(validSignedThumbUrl);
      expect(signedThumb.status).toBe(200);
    });

    it('returns signed streamUrl and thumbnailUrl on memory list responses so browser media tags load with 200', async () => {
      const memListRes = await request(app)
        .get(`/api/families/${familyAId}/memories`)
        .set('Authorization', `Bearer ${customerAdminToken}`);
      expect(memListRes.status).toBe(200);

      const memories = memListRes.body.data?.memories || [];
      expect(memories.length).toBeGreaterThanOrEqual(1);
      const firstMedia = memories[0]?.media?.[0];
      expect(firstMedia?.streamUrl).toContain('token=');
      expect(firstMedia?.streamUrl).toContain('expires=');

      const browserImgRes = await request(app).get(firstMedia.streamUrl);
      expect(browserImgRes.status).toBe(200);
    });
  });

  describe('Preservation of Three-Tier Login & Cross-Tenant Isolation', () => {
    it('allows Customer Admin A to read and write Family A, blocks Family B access (403)', async () => {
      const readOwn = await request(app)
        .get(`/api/families/${familyAId}/tree`)
        .set('Authorization', `Bearer ${customerAdminToken}`);
      expect(readOwn.status).toBe(200);

      const addOwn = await request(app)
        .post(`/api/families/${familyAId}/members`)
        .set('Authorization', `Bearer ${customerAdminToken}`)
        .send({ firstName: 'Legit', lastName: 'Ancestor', gender: 'FEMALE', dateOfBirth: '1970-05-12' });
      expect(addOwn.status).toBe(201);

      const readOther = await request(app)
        .get(`/api/families/${familyBId}/tree`)
        .set('Authorization', `Bearer ${customerAdminToken}`);
      expect(readOther.status).toBe(403);
    });

    it('allows Shared Viewer A to read Family A tree (200) and blocks write mutations (403)', async () => {
      const viewerRead = await request(app)
        .get(`/api/families/${familyAId}/tree`)
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(viewerRead.status).toBe(200);

      const viewerWrite = await request(app)
        .post(`/api/families/${familyAId}/members`)
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({ firstName: 'Unauthorized', lastName: 'Edit', gender: 'MALE' });
      expect(viewerWrite.status).toBe(403);
    });
  });
});

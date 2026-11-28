import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createApp } from '../server/src/app.ts';
import { database } from '../server/src/config/database.ts';
import { migrateSqliteToMongo } from '../server/src/scripts/migrateSqliteToMongo.ts';
import { SuperAdminCredential } from '../server/src/models/SuperAdminCredential.ts';
import { CustomerTenant } from '../server/src/models/CustomerTenant.ts';
import { SequenceCounter } from '../server/src/models/SequenceCounter.ts';
import { Family } from '../server/src/models/Family.ts';
import { User } from '../server/src/models/User.ts';
import { FamilyMembership } from '../server/src/models/FamilyMembership.ts';
import { RefreshToken } from '../server/src/models/RefreshToken.ts';
import { Role, UserStatus } from '../server/src/constants/index.ts';

const app = createApp();

describe('Phase 2: Complete SQLite-to-MongoDB Migration & Data Integrity Suite', () => {
  const realSqlitePath = path.join(process.cwd(), 'data', 'superadmin.sqlite');
  let originalSqliteStatBefore: fs.Stats | null = null;
  let tempFixtureSqlitePath = '';

  const FIXTURE_MASTER_EMAIL = 'superadmin@familyroots.heritage';
  const FIXTURE_MASTER_PASS = 'MigratedMaster!2026';
  const FIXTURE_ADMIN_PASS = 'MigratedAdmin!2026';
  const FIXTURE_VIEWER_PASS = 'MigratedViewer!2026';

  let fixtureMasterHash = '';
  let fixtureAdminHash = '';
  let fixtureViewerHash = '';

  let masterToken = '';

  beforeAll(async () => {
    await database.connect();

    if (fs.existsSync(realSqlitePath)) {
      originalSqliteStatBefore = fs.statSync(realSqlitePath);
    }

    // Build an isolated SQLite fixture with known plaintext passwords AND exact bcrypt hashes
    // to verify end-to-end migration + exact hash preservation + live login without touching real SQLite
    fixtureMasterHash = bcrypt.hashSync(FIXTURE_MASTER_PASS, 10);
    fixtureAdminHash = bcrypt.hashSync(FIXTURE_ADMIN_PASS, 10);
    fixtureViewerHash = bcrypt.hashSync(FIXTURE_VIEWER_PASS, 10);

    tempFixtureSqlitePath = path.join(os.tmpdir(), `familyroots-migration-test-${Date.now()}.sqlite`);
    const db = new Database(tempFixtureSqlitePath);
    db.exec(`
      CREATE TABLE super_admin_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE customers_family_trees (
        customer_id TEXT PRIMARY KEY,
        customer_name TEXT NOT NULL,
        customer_email TEXT NOT NULL DEFAULT '',
        customer_mobile TEXT NOT NULL DEFAULT '',
        admin_code TEXT NOT NULL DEFAULT '',
        admin_email TEXT NOT NULL,
        admin_password_hash TEXT NOT NULL,
        viewer_login_code TEXT NOT NULL,
        viewer_password_hash TEXT NOT NULL DEFAULT '',
        family_tree_name TEXT NOT NULL,
        family_tree_id TEXT NOT NULL,
        created_time DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    db.prepare(
      'INSERT INTO super_admin_credentials (id, email, password_hash, updated_at) VALUES (1, ?, ?, ?)'
    ).run(FIXTURE_MASTER_EMAIL, fixtureMasterHash, '2026-11-13T14:09:08.000Z');

    db.prepare(`
      INSERT INTO customers_family_trees (
        customer_id, customer_name, customer_email, customer_mobile,
        admin_code, admin_email, admin_password_hash,
        viewer_login_code, viewer_password_hash,
        family_tree_name, family_tree_id, created_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'CUST-1001',
      'Kiran Pattara',
      '', // Legacy blank customer_email edge case from real SQLite
      '+919876543210',
      'ADM-1001',
      'admin@pattara.heritage',
      fixtureAdminHash,
      'VIEW-1001',
      fixtureViewerHash,
      'Pattara Family',
      '6b0a28275890af09f0140c63',
      '2026-11-13T14:09:15.930Z'
    );
    db.close();
  });

  afterAll(async () => {
    if (tempFixtureSqlitePath && fs.existsSync(tempFixtureSqlitePath)) {
      fs.unlinkSync(tempFixtureSqlitePath);
    }
    await database.disconnect();
  });

  describe('1. Safe SQLite Migration & Idempotency Verification', () => {
    it('migrates real data/superadmin.sqlite cleanly without modifying the original SQLite file', async () => {
      if (!fs.existsSync(realSqlitePath)) return;

      const report = await migrateSqliteToMongo({
        sqlitePath: realSqlitePath,
        useExistingConnection: true,
      });

      expect(report.errors).toEqual([]);
      expect(report.sourceCounts.superAdminCredentials).toBe(1);
      expect(report.sourceCounts.customers).toBeGreaterThanOrEqual(1);
      expect(report.destinationCounts.superAdminCredentials).toBe(1);
      expect(report.destinationCounts.customerTenants).toBe(report.sourceCounts.customers);
      expect(report.sequenceCounter.seq).toBeGreaterThanOrEqual(1001);

      // Verify exact bcrypt hashes from real SQLite were copied verbatim without re-hashing
      const readOnlyDb = new Database(realSqlitePath, { readonly: true });
      const realSuper = readOnlyDb
        .prepare('SELECT email, password_hash FROM super_admin_credentials WHERE id = 1')
        .get() as { email: string; password_hash: string };
      const realCust = readOnlyDb
        .prepare('SELECT * FROM customers_family_trees WHERE customer_id = ?')
        .get('CUST-1001') as any;
      readOnlyDb.close();

      const migratedSuper = await SuperAdminCredential.findOne({ singletonKey: 'MASTER_ADMIN' });
      expect(migratedSuper).toBeTruthy();
      expect(migratedSuper!.email).toBe(realSuper.email.toLowerCase());
      expect(migratedSuper!.passwordHash).toBe(realSuper.password_hash);

      const migratedCust = await CustomerTenant.findOne({ customerId: 'CUST-1001' });
      expect(migratedCust).toBeTruthy();
      expect(migratedCust!.adminPasswordHash).toBe(realCust.admin_password_hash);
      expect(migratedCust!.viewerPasswordHash).toBe(realCust.viewer_password_hash);
      expect(migratedCust!.familyTreeId.toString()).toBe(realCust.family_tree_id);

      // Verify idempotent re-run creates zero duplicates
      const rerunReport = await migrateSqliteToMongo({
        sqlitePath: realSqlitePath,
        useExistingConnection: true,
      });
      expect(rerunReport.errors).toEqual([]);
      expect(rerunReport.destinationCounts.superAdminCredentials).toBe(1);
      expect(rerunReport.destinationCounts.customerTenants).toBe(report.destinationCounts.customerTenants);
      expect(rerunReport.destinationCounts.memberships).toBe(report.destinationCounts.memberships);

      // Verify original SQLite file remained completely unmodified
      const statAfter = fs.statSync(realSqlitePath);
      expect(statAfter.size).toBe(originalSqliteStatBefore!.size);
      expect(statAfter.mtimeMs).toBe(originalSqliteStatBefore!.mtimeMs);
    });

    it('migrates fixture SQLite preserving exact bcrypt hashes, IDs, codes, phone, and SequenceCounter', async () => {
      // Clear collections before running clean fixture migration test
      await Promise.all([
        SuperAdminCredential.deleteMany({}),
        CustomerTenant.deleteMany({}),
        SequenceCounter.deleteMany({}),
        FamilyMembership.deleteMany({}),
        RefreshToken.deleteMany({}),
        User.deleteMany({}),
        Family.deleteMany({}),
      ]);

      const report = await migrateSqliteToMongo({
        sqlitePath: tempFixtureSqlitePath,
        useExistingConnection: true,
      });

      expect(report.errors).toEqual([]);
      expect(report.sourceCounts).toEqual({ superAdminCredentials: 1, customers: 1 });
      expect(report.destinationCounts.superAdminCredentials).toBe(1);
      expect(report.destinationCounts.customerTenants).toBe(1);
      expect(report.destinationCounts.families).toBe(1);
      expect(report.destinationCounts.adminUsers).toBe(1);
      expect(report.destinationCounts.viewerUsers).toBe(1);
      expect(report.destinationCounts.memberships).toBe(2);
      expect(report.sequenceCounter).toEqual({
        id: 'customer_id',
        seq: 1001,
        nextCustomerId: 'CUST-1002',
      });

      // Exact hash preservation (no re-hashing)
      const superDoc = await SuperAdminCredential.findOne({ singletonKey: 'MASTER_ADMIN' });
      expect(superDoc!.passwordHash).toBe(fixtureMasterHash);

      const tenantDoc = await CustomerTenant.findOne({ customerId: 'CUST-1001' });
      expect(tenantDoc!.adminPasswordHash).toBe(fixtureAdminHash);
      expect(tenantDoc!.viewerPasswordHash).toBe(fixtureViewerHash);
      expect(tenantDoc!.customerMobile).toBe('+919876543210');
      expect(tenantDoc!.customerEmail).toBe('admin@pattara.heritage');
      expect(tenantDoc!.familyTreeId.toString()).toBe('6b0a28275890af09f0140c63');

      // Re-run idempotency check
      const secondRun = await migrateSqliteToMongo({
        sqlitePath: tempFixtureSqlitePath,
        useExistingConnection: true,
      });
      expect(secondRun.errors).toEqual([]);
      expect(secondRun.destinationCounts.customerTenants).toBe(1);
      expect(secondRun.destinationCounts.adminUsers).toBe(1);
      expect(secondRun.destinationCounts.viewerUsers).toBe(1);
      expect(secondRun.destinationCounts.memberships).toBe(2);
    });
  });

  describe('2. Three-Tier Login & Existing Password Hash Authentication', () => {
    it('authenticates Master Admin using migrated bcrypt hash via /api/access/masteradmin and /api/auth/login', async () => {
      const res1 = await request(app).post('/api/access/masteradmin').send({
        email: FIXTURE_MASTER_EMAIL.toUpperCase(),
        password: FIXTURE_MASTER_PASS,
      });
      expect(res1.status).toBe(200);
      expect(res1.body.data.user.role).toBe(Role.SUPER_ADMIN);
      masterToken = res1.body.data.accessToken;

      const res2 = await request(app).post('/api/auth/login').send({
        email: FIXTURE_MASTER_EMAIL,
        password: FIXTURE_MASTER_PASS,
      });
      expect(res2.status).toBe(200);
      expect(res2.body.data.user.role).toBe(Role.SUPER_ADMIN);

      const badRes = await request(app).post('/api/access/masteradmin').send({
        email: FIXTURE_MASTER_EMAIL,
        password: 'WrongPassword!123',
      });
      expect(badRes.status).toBe(401);
    });

    it('authenticates Customer Admin using migrated bcrypt hash via case-insensitive Admin Code and Email', async () => {
      const byLowerCode = await request(app).post('/api/auth/login').send({
        email: 'adm-1001',
        password: FIXTURE_ADMIN_PASS,
      });
      expect(byLowerCode.status).toBe(200);
      expect(byLowerCode.body.data.user.role).toBe(Role.ADMIN);
      expect(byLowerCode.body.data.user.familyTreeId).toBe('6b0a28275890af09f0140c63');

      const byEmail = await request(app).post('/api/auth/login').send({
        email: 'ADMIN@PATTARA.HERITAGE',
        password: FIXTURE_ADMIN_PASS,
      });
      expect(byEmail.status).toBe(200);
      expect(byEmail.body.data.user.role).toBe(Role.ADMIN);
    });

    it('authenticates Shared Viewer using migrated bcrypt hash via case-insensitive Viewer Code', async () => {
      const res = await request(app).post('/api/auth/login').send({
        email: 'view-1001',
        password: FIXTURE_VIEWER_PASS,
      });
      expect(res.status).toBe(200);
      expect(res.body.data.user.role).toBe(Role.VIEWER);
      expect(res.body.data.user.familyTreeId).toBe('6b0a28275890af09f0140c63');
    });
  });

  describe('3. Customer Creation, Atomic Sequence ID Generation & Duplicate Rejection', () => {
    let customer2FamilyId = '';
    let customer2AdminToken = '';
    let customer2ViewerToken = '';
    let customer2AdminRefresh = '';
    let customer2ViewerRefresh = '';

    it('auto-generates sequential CUST-1002 / ADM-1002 / VIEW-1002 using MongoDB SequenceCounter', async () => {
      const create2 = await request(app)
        .post('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_name: 'Meera Nair',
          customer_email: 'meera@nair.heritage',
          customer_mobile: '+15551112222',
          admin_password: 'NairAdmin!2026',
          viewer_password: 'NairViewer!2026',
          family_tree_name: 'Nair Dynasty',
        });

      expect(create2.status).toBe(201);
      expect(create2.body.data.customer_id).toBe('CUST-1002');
      expect(create2.body.data.admin_code).toBe('ADM-1002');
      expect(create2.body.data.viewer_login_code).toBe('VIEW-1002');
      expect(create2.body.data.customer_mobile).toBe('+15551112222');
      expect(create2.body.data.admin_password_hash).toBeUndefined();
      expect(create2.body.data.viewer_password_hash).toBeUndefined();
      customer2FamilyId = create2.body.data.family_tree_id;

      // Verify next sequential auto-generated ID is CUST-1003
      const create3 = await request(app)
        .post('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_name: 'Rohan Iyer',
          customer_email: 'rohan@iyer.heritage',
          customer_mobile: '+15553334444',
          admin_password: 'IyerAdmin!2026',
          viewer_password: 'IyerViewer!2026',
          family_tree_name: 'Iyer Lineage',
        });
      expect(create3.status).toBe(201);
      expect(create3.body.data.customer_id).toBe('CUST-1003');
      expect(create3.body.data.admin_code).toBe('ADM-1003');
      expect(create3.body.data.viewer_login_code).toBe('VIEW-1003');

      // Manual higher ID CUST-1010 syncs SequenceCounter so next auto ID is CUST-1011
      const create10 = await request(app)
        .post('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_id: 'CUST-1010',
          customer_name: 'Ananya Rao',
          customer_email: 'ananya@rao.heritage',
          customer_mobile: '+15555556666',
          admin_password: 'RaoAdmin!2026',
          viewer_password: 'RaoViewer!2026',
          family_tree_name: 'Rao Chronicle',
        });
      expect(create10.status).toBe(201);
      expect(create10.body.data.customer_id).toBe('CUST-1010');

      const create11 = await request(app)
        .post('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_name: 'Vikram Menon',
          customer_email: 'vikram@menon.heritage',
          customer_mobile: '+15557778888',
          admin_password: 'MenonAdmin!2026',
          viewer_password: 'MenonViewer!2026',
          family_tree_name: 'Menon Roots',
        });
      expect(create11.status).toBe(201);
      expect(create11.body.data.customer_id).toBe('CUST-1011');
    }, 15000);

    it('rejects duplicate customer IDs, admin codes, and viewer codes (case-insensitive) with 409', async () => {
      // Duplicate Customer ID
      const dupId = await request(app)
        .post('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_id: 'cust-1002',
          customer_name: 'Dup ID',
          customer_email: 'dupid@example.test',
          customer_mobile: '+15550000001',
          admin_code: 'ADM-9001',
          viewer_login_code: 'VIEW-9001',
          admin_password: 'Password!123',
          viewer_password: 'Password!123',
          family_tree_name: 'Dup ID Tree',
        });
      expect(dupId.status).toBe(409);

      // Duplicate Admin Code (lowercase variant)
      const dupAdmin = await request(app)
        .post('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_id: 'CUST-9002',
          customer_name: 'Dup Admin',
          customer_email: 'dupadmin@example.test',
          customer_mobile: '+15550000002',
          admin_code: 'adm-1002',
          viewer_login_code: 'VIEW-9002',
          admin_password: 'Password!123',
          viewer_password: 'Password!123',
          family_tree_name: 'Dup Admin Tree',
        });
      expect(dupAdmin.status).toBe(409);

      // Duplicate Viewer Code (lowercase variant)
      const dupViewer = await request(app)
        .post('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_id: 'CUST-9003',
          customer_name: 'Dup Viewer',
          customer_email: 'dupviewer@example.test',
          customer_mobile: '+15550000003',
          admin_code: 'ADM-9003',
          viewer_login_code: 'view-1002',
          admin_password: 'Password!123',
          viewer_password: 'Password!123',
          family_tree_name: 'Dup Viewer Tree',
        });
      expect(dupViewer.status).toBe(409);
    });

    it('updates customer details, viewer code, passwords, and enforces family tree name-lock & strict isolation', async () => {
      // Login as CUST-1002 Admin
      const loginAdmin = await request(app).post('/api/auth/login').send({
        email: 'ADM-1002',
        password: 'NairAdmin!2026',
      });
      expect(loginAdmin.status).toBe(200);
      customer2AdminToken = loginAdmin.body.data.accessToken;

      // Verify Customer Admin cannot rename provisioned family tree (name stays locked)
      const renameAttempt = await request(app)
        .patch(`/api/families/${customer2FamilyId}`)
        .set('Authorization', `Bearer ${customer2AdminToken}`)
        .send({ name: 'Hijacked Tree Name', motto: 'Updated Motto' });
      expect(renameAttempt.status).toBe(200);
      expect(renameAttempt.body.data.name).toBe('Nair Dynasty');
      expect(renameAttempt.body.data.motto).toBe('Updated Motto');

      // Verify Customer Admin cannot read CUST-1001 credentials (strict isolation, no all[0] fallback)
      const crossCreds = await request(app)
        .get('/api/auth/access-credentials?familyTreeId=6b0a28275890af09f0140c63')
        .set('Authorization', `Bearer ${customer2AdminToken}`);
      expect(crossCreds.status).toBe(403);

      // Verify Customer Admin CAN read own credentials
      const ownCreds = await request(app)
        .get(`/api/auth/access-credentials?familyTreeId=${customer2FamilyId}`)
        .set('Authorization', `Bearer ${customer2AdminToken}`);
      expect(ownCreds.status).toBe(200);
      expect(ownCreds.body.data.customerId).toBe('CUST-1002');
      expect(ownCreds.body.data.adminCode).toBe('ADM-1002');
      expect(ownCreds.body.data.viewerCode).toBe('VIEW-1002');

      // Verify Customer Admin can rotate own Admin & Viewer passwords via /api/auth/access-credentials
      const rotateCreds = await request(app)
        .put('/api/auth/access-credentials')
        .set('Authorization', `Bearer ${customer2AdminToken}`)
        .send({
          currentPassword: 'NairAdmin!2026',
          adminPassword: 'NairAdminRotated!2026',
          viewerPassword: 'NairViewerRotated!2026',
          familyTreeId: customer2FamilyId,
        });
      expect(rotateCreds.status).toBe(200);

      // Old passwords rejected, new passwords accepted
      const oldAdminLogin = await request(app).post('/api/auth/login').send({
        email: 'ADM-1002',
        password: 'NairAdmin!2026',
      });
      expect(oldAdminLogin.status).toBe(401);

      const newAdminLogin = await request(app).post('/api/auth/login').send({
        email: 'ADM-1002',
        password: 'NairAdminRotated!2026',
      });
      expect(newAdminLogin.status).toBe(200);

      // Master Admin updates CUST-1002: tree name, mobile, viewer code (without changing viewer password!)
      const masterUpdate = await request(app)
        .put('/api/super-admin/customers/CUST-1002')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({
          customer_name: 'Meera Nair Updated',
          customer_email: 'meera.updated@nair.heritage',
          customer_mobile: '+15559990000',
          admin_code: 'ADM-1002',
          viewer_login_code: 'VIEW-1002-NEW',
          family_tree_name: 'Nair Royal Heritage',
        });
      expect(masterUpdate.status).toBe(200);
      expect(masterUpdate.body.data.family_tree_name).toBe('Nair Royal Heritage');
      expect(masterUpdate.body.data.viewer_login_code).toBe('VIEW-1002-NEW');

      // Family name in MongoDB was synced by Master Admin update
      const updatedFamily = await Family.findById(customer2FamilyId);
      expect(updatedFamily!.name).toBe('Nair Royal Heritage');

      // Updated Viewer User email was synced even without password change, and logs in with rotated password
      const newViewerLogin = await request(app).post('/api/auth/login').send({
        email: 'VIEW-1002-NEW',
        password: 'NairViewerRotated!2026',
      });
      expect(newViewerLogin.status).toBe(200);
      customer2ViewerToken = newViewerLogin.body.data.accessToken;
      customer2ViewerRefresh = newViewerLogin.body.data.refreshToken;

      const updatedAdminLogin = await request(app).post('/api/auth/login').send({
        email: 'meera.updated@nair.heritage',
        password: 'NairAdminRotated!2026',
      });
      expect(updatedAdminLogin.status).toBe(200);
      customer2AdminToken = updatedAdminLogin.body.data.accessToken;
      customer2AdminRefresh = updatedAdminLogin.body.data.refreshToken;

      // Cross-tenant tree isolation check
      const ownTree = await request(app)
        .get(`/api/families/${customer2FamilyId}/tree`)
        .set('Authorization', `Bearer ${customer2AdminToken}`);
      expect(ownTree.status).toBe(200);

      const otherTree = await request(app)
        .get('/api/families/6b0a28275890af09f0140c63/tree')
        .set('Authorization', `Bearer ${customer2AdminToken}`);
      expect(otherTree.status).toBe(403);
    }, 15000);

    it('deactivates accounts, suspends memberships, and invalidates JWTs & refresh tokens on customer deletion', async () => {
      // Confirm tokens work prior to deletion
      const preDeleteCheck = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${customer2AdminToken}`);
      expect(preDeleteCheck.status).toBe(200);

      const deleteRes = await request(app)
        .delete('/api/super-admin/customers/CUST-1002')
        .set('Authorization', `Bearer ${masterToken}`);
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.data.deactivatedUsers).toBeGreaterThanOrEqual(2);

      // CustomerTenant removed
      const deletedTenant = await CustomerTenant.findOne({ customerId: 'CUST-1002' });
      expect(deletedTenant).toBeNull();

      // Associated Users are SUSPENDED
      const adminUser = await User.findOne({ email: 'meera.updated@nair.heritage' });
      const viewerUser = await User.findOne({ email: 'view-1002-new@familyroots.heritage' });
      expect(adminUser!.status).toBe(UserStatus.SUSPENDED);
      expect(viewerUser!.status).toBe(UserStatus.SUSPENDED);

      // Associated FamilyMemberships are SUSPENDED
      const activeMemberships = await FamilyMembership.countDocuments({
        familyId: customer2FamilyId,
        status: 'ACTIVE',
      });
      expect(activeMemberships).toBe(0);

      // Old JWT access tokens are immediately rejected (401 because tokenVersion was incremented)
      const postDeleteAdminJwt = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${customer2AdminToken}`);
      expect(postDeleteAdminJwt.status).toBe(401);

      const postDeleteViewerJwt = await request(app)
        .get(`/api/families/${customer2FamilyId}/tree`)
        .set('Authorization', `Bearer ${customer2ViewerToken}`);
      expect(postDeleteViewerJwt.status).toBe(401);

      // Old RefreshTokens are revoked and rejected
      const refreshAdmin = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: customer2AdminRefresh });
      expect(refreshAdmin.status).toBe(401);

      const refreshViewer = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: customer2ViewerRefresh });
      expect(refreshViewer.status).toBe(401);

      // Subsequent login attempts with deleted codes/emails fail
      const reloginAdmin = await request(app).post('/api/auth/login').send({
        email: 'ADM-1002',
        password: 'NairAdminRotated!2026',
      });
      expect(reloginAdmin.status).toBe(401);

      const reloginAdminEmail = await request(app).post('/api/auth/login').send({
        email: 'meera.updated@nair.heritage',
        password: 'NairAdminRotated!2026',
      });
      expect(reloginAdminEmail.status).toBe(401);

      const reloginViewer = await request(app).post('/api/auth/login').send({
        email: 'VIEW-1002-NEW',
        password: 'NairViewerRotated!2026',
      });
      expect(reloginViewer.status).toBe(401);
    });

    it('supports Master Admin stats, customer listing, and tree impersonation entirely from MongoDB', async () => {
      const statsRes = await request(app)
        .get('/api/super-admin/stats')
        .set('Authorization', `Bearer ${masterToken}`);
      expect(statsRes.status).toBe(200);
      expect(statsRes.body.data.databaseType).toBe('MongoDB (Mongoose)');
      expect(statsRes.body.data.totalCustomers).toBeGreaterThanOrEqual(1);

      const listRes = await request(app)
        .get('/api/super-admin/customers')
        .set('Authorization', `Bearer ${masterToken}`);
      expect(listRes.status).toBe(200);
      expect(Array.isArray(listRes.body.data)).toBe(true);
      expect(listRes.body.data.some((c: any) => c.customer_id === 'CUST-1001')).toBe(true);

      const impRes = await request(app)
        .post('/api/super-admin/impersonate')
        .set('Authorization', `Bearer ${masterToken}`)
        .send({ customerId: 'CUST-1001' });
      expect(impRes.status).toBe(200);
      expect(impRes.body.data.accessToken).toBeTruthy();
      expect(impRes.body.data.familyTreeId).toBe('6b0a28275890af09f0140c63');
    });

    it('returns 404 from getAccessCredentials when an authenticated user has no matching tenant (no all[0] fallback)', async () => {
      const orphanUser = await User.create({
        email: 'unlinked-admin@example.test',
        passwordHash: bcrypt.hashSync('OrphanPass!2026', 10),
        displayName: 'Unlinked Admin',
        role: Role.ADMIN,
        status: UserStatus.ACTIVE,
      });

      const orphanLogin = await request(app).post('/api/auth/login').send({
        email: 'unlinked-admin@example.test',
        password: 'OrphanPass!2026',
      });
      expect(orphanLogin.status).toBe(200);

      const credsRes = await request(app)
        .get('/api/auth/access-credentials')
        .set('Authorization', `Bearer ${orphanLogin.body.data.accessToken}`);
      expect(credsRes.status).toBe(404);
      expect(orphanUser._id).toBeTruthy();
    });
  });

  describe('4. Zero SQLite Dependency in Active Application Code', () => {
    it('confirms server/src/db/sqlDatabase.ts is removed and no active server file imports better-sqlite3 or sqlDatabase', () => {
      expect(fs.existsSync(path.join(process.cwd(), 'server', 'src', 'db', 'sqlDatabase.ts'))).toBe(false);

      const serverSrcDir = path.join(process.cwd(), 'server', 'src');
      const violations: string[] = [];

      function walk(dir: string) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(fullPath);
          } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.js')) {
            const rel = path.relative(process.cwd(), fullPath);
            // Allow the standalone one-time migration script to read SQLite
            if (rel === path.join('server', 'src', 'scripts', 'migrateSqliteToMongo.ts')) {
              continue;
            }
            const content = fs.readFileSync(fullPath, 'utf8');
            if (/better-sqlite3|sqlDatabase|SqlDatabase/.test(content)) {
              violations.push(rel);
            }
          }
        }
      }

      walk(serverSrcDir);
      expect(violations).toEqual([]);
    });
  });
});

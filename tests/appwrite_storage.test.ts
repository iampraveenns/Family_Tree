import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../server/src/app.ts';
import { User } from '../server/src/models/User.ts';
import { Family } from '../server/src/models/Family.ts';
import { FamilyMembership } from '../server/src/models/FamilyMembership.ts';
import { FamilyMember } from '../server/src/models/FamilyMember.ts';
import { Memory } from '../server/src/models/Memory.ts';
import { Media } from '../server/src/models/Media.ts';
import { SecurityUtils } from '../server/src/utils/security.ts';
import { Role, UserStatus, DEFAULT_ROLE_PERMISSIONS, MemoryType, MemoryVisibility } from '../server/src/constants/index.ts';
import {
  AppwriteStorageService,
  type IAppwriteStorageClient,
} from '../server/src/services/storage/AppwriteStorageService.ts';
import {
  setMediaStorageService,
  resetMediaStorageService,
  getMediaStorageService,
} from '../server/src/services/storage/MediaStorageService.ts';

// Valid tiny 1x1 PNG binary
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

// Valid minimal MP4 binary with ftyp header
const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // ....ftyp
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74, // ....mdat
]);

// Valid minimal WAV binary (RIFF....WAVE)
const TINY_WAV = Buffer.from('RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary');

function createMockAppwriteClient() {
  const store = new Map<string, { buffer: Buffer; permissions?: string[]; bucketId: string }>();
  const calls: Array<{ op: string; fileId: string; permissions?: string[] }> = [];

  const client: IAppwriteStorageClient = {
    async createFile({ bucketId, fileId, file, permissions }) {
      const chunks: Buffer[] = [];
      let rawBuffer: Buffer;
      if (file && typeof file.toUint8Array === 'function') {
        rawBuffer = Buffer.from(await file.toUint8Array());
      } else if (file && typeof file.arrayBuffer === 'function') {
        rawBuffer = Buffer.from(await file.arrayBuffer());
      } else if (Buffer.isBuffer(file)) {
        rawBuffer = file;
      } else if (file && typeof file.stream === 'function') {
        const reader = file.stream().getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
        }
        rawBuffer = Buffer.concat(chunks);
      } else {
        rawBuffer = Buffer.from('mock');
      }
      store.set(fileId, { buffer: rawBuffer, permissions, bucketId });
      calls.push({ op: 'createFile', fileId, permissions });
      return { $id: fileId, bucketId, sizeOriginal: rawBuffer.length };
    },
    async getFile({ fileId }) {
      if (!store.has(fileId)) {
        throw new Error(`File ${fileId} not found`);
      }
      calls.push({ op: 'getFile', fileId });
      return { $id: fileId, sizeOriginal: store.get(fileId)!.buffer.length };
    },
    async getFileDownload({ fileId }) {
      const entry = store.get(fileId);
      if (!entry) {
        throw new Error(`File ${fileId} not found`);
      }
      calls.push({ op: 'getFileDownload', fileId });
      return entry.buffer;
    },
    async getFileView({ fileId }) {
      const entry = store.get(fileId);
      if (!entry) {
        throw new Error(`File ${fileId} not found`);
      }
      calls.push({ op: 'getFileView', fileId });
      return entry.buffer;
    },
    async deleteFile({ fileId }) {
      calls.push({ op: 'deleteFile', fileId });
      store.delete(fileId);
      return {};
    },
  };

  return { client, store, calls };
}

describe('Appwrite Cloud Storage Integration', () => {
  let mongoServer: MongoMemoryServer;
  let app: any;
  let mockAppwrite: ReturnType<typeof createMockAppwriteClient>;

  let familyAId: string;
  let familyBId: string;
  let adminAToken: string;
  let viewerAToken: string;
  let adminBToken: string;
  let adminAUserId: string;
  let viewerAUserId: string;
  let memberAId: string;
  let legacyBase64MemberId: string;
  let privateMemoryAId: string;
  let publicMemoryAId: string;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    app = createApp();

    const makeUser = async (email: string, name: string, role: Role = Role.VIEWER) => {
      const passwordHash = await SecurityUtils.hashPassword('StrongTestPass!123');
      const user = await User.create({
        email,
        displayName: name,
        passwordHash,
        status: UserStatus.ACTIVE,
        role,
        tokenVersion: 0,
      });
      const token = SecurityUtils.generateAccessToken({
        _id: user._id.toString(),
        email: user.email,
        tokenVersion: user.tokenVersion,
      });
      return { user, token };
    };

    const adminA = await makeUser('appwrite-admin-a@example.com', 'Admin A');
    const viewerA = await makeUser('appwrite-viewer-a@example.com', 'Viewer A');
    const adminB = await makeUser('appwrite-admin-b@example.com', 'Admin B');
    adminAUserId = adminA.user._id.toString();
    viewerAUserId = viewerA.user._id.toString();
    adminAToken = adminA.token;
    viewerAToken = viewerA.token;
    adminBToken = adminB.token;

    const famA = await Family.create({ name: 'Family A Appwrite', createdBy: adminA.user._id });
    const famB = await Family.create({ name: 'Family B Appwrite', createdBy: adminB.user._id });
    familyAId = famA._id.toString();
    familyBId = famB._id.toString();

    await FamilyMembership.create({
      familyId: famA._id,
      userId: adminA.user._id,
      role: Role.FAMILY_ADMIN,
      status: 'ACTIVE',
      permissions: DEFAULT_ROLE_PERMISSIONS[Role.FAMILY_ADMIN],
    });
    await FamilyMembership.create({
      familyId: famA._id,
      userId: viewerA.user._id,
      role: Role.VIEWER,
      status: 'ACTIVE',
      permissions: DEFAULT_ROLE_PERMISSIONS[Role.VIEWER],
    });
    await FamilyMembership.create({
      familyId: famB._id,
      userId: adminB.user._id,
      role: Role.FAMILY_ADMIN,
      status: 'ACTIVE',
      permissions: DEFAULT_ROLE_PERMISSIONS[Role.FAMILY_ADMIN],
    });

    const memberA = await FamilyMember.create({
      familyId: famA._id,
      firstName: 'Asha',
      lastName: 'Nair',
      gender: 'FEMALE',
      dateOfBirth: '1990-04-12',
      isLiving: true,
      createdBy: adminA.user._id,
    });
    memberAId = memberA._id.toString();

    const legacyMember = await FamilyMember.create({
      familyId: famA._id,
      firstName: 'Legacy',
      lastName: 'Portrait',
      gender: 'MALE',
      dateOfBirth: '1950-01-01',
      isLiving: true,
      profilePhoto: TINY_PNG_DATA_URL,
      profilePhotoStorageProvider: 'base64',
      createdBy: adminA.user._id,
    });
    legacyBase64MemberId = legacyMember._id.toString();

    const pubMem = await Memory.create({
      familyId: famA._id,
      title: 'Family Festival',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.FAMILY,
      createdBy: adminA.user._id,
    });
    publicMemoryAId = pubMem._id.toString();

    const privMem = await Memory.create({
      familyId: famA._id,
      title: 'Private Keepsake',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.PRIVATE,
      createdBy: adminA.user._id,
    });
    privateMemoryAId = privMem._id.toString();
  });

  beforeEach(() => {
    mockAppwrite = createMockAppwriteClient();
    setMediaStorageService(
      new AppwriteStorageService({
        bucketId: 'familyroots-test-bucket',
        client: mockAppwrite.client,
      })
    );
  });

  afterAll(async () => {
    resetMediaStorageService();
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('uploads, downloads, streams with Range 206, checks existence, and deletes privately in AppwriteStorageService', async () => {
    const svc = getMediaStorageService() as AppwriteStorageService;
    const upload = await svc.uploadFileWithMetadata('families/a/test.png', TINY_PNG, 'image/png', 'test.png');

    expect(upload.fileId).toBeTruthy();
    expect(upload.bucketId).toBe('familyroots-test-bucket');
    expect(upload.storageKey).toBe(`appwrite:${upload.fileId}`);
    // Verify private upload (empty permissions array)
    expect(mockAppwrite.calls[0].permissions).toEqual([]);

    expect(await svc.exists(upload.storageKey)).toBe(true);
    const downloaded = await svc.getFileBuffer(upload.storageKey);
    expect(Buffer.compare(downloaded, TINY_PNG)).toBe(0);

    const rangeRes = await svc.getFileStream(upload.storageKey, { start: 0, end: 7 });
    expect(rangeRes.contentRange).toBe(`bytes 0-7/${TINY_PNG.length}`);
    expect(rangeRes.contentLength).toBe(8);

    await svc.deleteFile(upload.storageKey);
    expect(await svc.exists(upload.storageKey)).toBe(false);
  });

  it('fails clearly when Appwrite credentials contain <REGION> placeholder or are missing without leaking secrets', async () => {
    const unconfigured = new AppwriteStorageService({
      endpoint: 'https://<REGION>.cloud.appwrite.io/v1',
      projectId: 'proj-1',
      bucketId: 'bucket-1',
      apiKey: 'secret-value-must-never-appear',
    });

    await expect(
      unconfigured.uploadFileWithMetadata('k', TINY_PNG, 'image/png')
    ).rejects.toThrow(/placeholder region/i);
    await expect(
      unconfigured.uploadFileWithMetadata('k', TINY_PNG, 'image/png')
    ).rejects.not.toThrow(/secret-value-must-never-appear/);
  });

  it('uploads a profile photo to Appwrite Storage and stores only metadata and file ID (no Base64) in MongoDB', async () => {
    const res = await request(app)
      .post(`/api/families/${familyAId}/media/upload`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .field('purpose', 'PROFILE_PHOTO')
      .field('memberId', memberAId)
      .attach('file', TINY_PNG, { filename: 'asha.png', contentType: 'image/png' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const mediaData = res.body.data;
    expect(mediaData.storageProvider).toBe('appwrite');
    expect(mediaData.appwriteFileId).toBeTruthy();
    expect(mediaData.profilePhotoUrl).toMatch(/^\/api\/media\/[a-f0-9]{24}\/view$/);

    // MongoDB member record must NOT contain Base64 image data
    const memberDoc = await FamilyMember.findById(memberAId).lean();
    expect(memberDoc?.profilePhoto?.startsWith('data:')).toBe(false);
    expect(memberDoc?.profilePhotoStorageProvider).toBe('appwrite');
    expect(memberDoc?.profilePhotoFileId).toBe(mediaData.appwriteFileId);
    expect(memberDoc?.profilePhotoMediaId?.toString()).toBe(mediaData.mediaId);

    // View inline route returns 200 with private cache & nosniff headers
    const viewRes = await request(app)
      .get(`/api/media/${mediaData.mediaId}/view`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers['content-disposition']).toMatch(/^inline;/);
    expect(viewRes.headers['x-content-type-options']).toBe('nosniff');
    expect(viewRes.headers['cache-control']).toContain('private');

    // Download route forces attachment disposition
    const dlRes = await request(app)
      .get(`/api/media/${mediaData.mediaId}/download`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-disposition']).toMatch(/^attachment;/);

    // Unauthenticated view & download rejected (401)
    expect((await request(app).get(`/api/media/${mediaData.mediaId}/view`)).status).toBe(401);
    expect((await request(app).get(`/api/media/${mediaData.mediaId}/download`)).status).toBe(401);

    // Cross-family user rejected (403)
    expect(
      (await request(app).get(`/api/media/${mediaData.mediaId}/view`).set('Authorization', `Bearer ${adminBToken}`)).status
    ).toBe(403);
    expect(
      (await request(app).delete(`/api/media/${mediaData.mediaId}`).set('Authorization', `Bearer ${adminBToken}`)).status
    ).toBe(403);

    // Delete removes Appwrite object, MongoDB Media record, and clears member profile photo reference
    const delRes = await request(app)
      .delete(`/api/media/${mediaData.mediaId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(delRes.status).toBe(200);
    expect(mockAppwrite.store.has(mediaData.appwriteFileId)).toBe(false);
    expect(await Media.findById(mediaData.mediaId)).toBeNull();
    const updatedMember = await FamilyMember.findById(memberAId).lean();
    expect(updatedMember?.profilePhoto).toBe('');
  });

  it('uploads Memory Vault photo, video, and audio files to Appwrite Storage with Range streaming', async () => {
    const photoRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${publicMemoryAId}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG, { filename: 'festival.png', contentType: 'image/png' });
    expect(photoRes.status).toBe(201);
    expect(photoRes.body.data.storageProvider).toBe('appwrite');
    expect(photoRes.body.data.appwriteFileId).toBeTruthy();

    const videoRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${publicMemoryAId}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_MP4, { filename: 'clip.mp4', contentType: 'video/mp4' });
    expect(videoRes.status).toBe(201);
    expect(videoRes.body.data.storageProvider).toBe('appwrite');

    // HTTP Range request for video seeking returns 206 Partial Content
    const rangeStreamRes = await request(app)
      .get(`/api/media/${videoRes.body.data.id}/stream`)
      .set('Authorization', `Bearer ${viewerAToken}`)
      .set('Range', 'bytes=0-11');
    expect(rangeStreamRes.status).toBe(206);
    expect(rangeStreamRes.headers['content-range']).toBe(`bytes 0-11/${TINY_MP4.length}`);
    expect(rangeStreamRes.headers['accept-ranges']).toBe('bytes');

    const audioRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${publicMemoryAId}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_WAV, { filename: 'story.wav', contentType: 'audio/wav' });
    expect(audioRes.status).toBe(201);
    expect(audioRes.body.data.storageProvider).toBe('appwrite');
    expect(audioRes.body.data.downloadUrl).toContain('/download?token=');
  });

  it('blocks unauthorized users and same-family viewers from accessing private media', async () => {
    const privUpload = await request(app)
      .post(`/api/families/${familyAId}/memories/${privateMemoryAId}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG, { filename: 'secret.png', contentType: 'image/png' });
    expect(privUpload.status).toBe(201);
    const privId = privUpload.body.data.id;

    // Owner/admin can access
    expect(
      (await request(app).get(`/api/media/${privId}/view`).set('Authorization', `Bearer ${adminAToken}`)).status
    ).toBe(200);

    // Same-family non-admin viewer cannot view/download private media
    expect(
      (await request(app).get(`/api/media/${privId}/view`).set('Authorization', `Bearer ${viewerAToken}`)).status
    ).toBe(403);
    expect(
      (await request(app).get(`/api/media/${privId}/download`).set('Authorization', `Bearer ${viewerAToken}`)).status
    ).toBe(403);

    // Family B user cannot access or attach Family A media to a Family B member
    const attachRes = await request(app)
      .post(`/api/families/${familyBId}/members`)
      .set('Authorization', `Bearer ${adminBToken}`)
      .send({
        firstName: 'Intruder',
        lastName: 'Member',
        gender: 'MALE',
        dateOfBirth: '1995-01-01',
        profilePhotoMediaId: privId,
      });
    expect(attachRes.status).toBe(403);

    // Tampered signed URL returns 401
    const badTokenRes = await request(app).get(
      `/api/media/${privId}/view?token=invalid&expires=${Math.floor(Date.now() / 1000) + 3600}`
    );
    expect(badTokenRes.status).toBe(401);
  });

  it('keeps existing Base64 profile photos readable until migration is completed', async () => {
    const memberRes = await request(app)
      .get(`/api/families/${familyAId}/members/${legacyBase64MemberId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(memberRes.status).toBe(200);
    expect(memberRes.body.data.profilePhoto).toBe(TINY_PNG_DATA_URL);

    const treeRes = await request(app)
      .get(`/api/families/${familyAId}/tree`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(treeRes.status).toBe(200);
    const legacyNode = treeRes.body.data.members.find((m: any) => m.id === legacyBase64MemberId);
    expect(legacyNode?.profilePhoto).toBe(TINY_PNG_DATA_URL);
  });

  it('never exposes APPWRITE_API_KEY in frontend code or health endpoint output', async () => {
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.services.storage).toHaveProperty('appwriteConfigured');
    expect(healthRes.body.services.storage).toHaveProperty('appwriteMissingVars');
    // Must only ever list missing env var names, never expose any secret/key value
    const rawHealth = JSON.stringify(healthRes.body);
    expect(rawHealth).not.toContain('standard_');
    expect(rawHealth).not.toContain('apiKey');
    if (process.env.APPWRITE_API_KEY) {
      expect(rawHealth).not.toContain(process.env.APPWRITE_API_KEY);
    }

    // Scan src/ and index.html for any occurrence of APPWRITE_API_KEY
    const walkFiles = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const out: string[] = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...walkFiles(full));
        else if (/\.(ts|tsx|js|jsx|html|css)$/.test(e.name)) out.push(full);
      }
      return out;
    };

    const frontendFiles = [
      ...walkFiles(path.resolve(process.cwd(), 'src')),
      path.resolve(process.cwd(), 'index.html'),
    ];
    for (const file of frontendFiles) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toContain('APPWRITE_API_KEY');
    }
  });

  it('aligns MediaStorageService driver selection and /api/health diagnostics for STORAGE_PROVIDER', async () => {
    const saved = {
      STORAGE_PROVIDER: process.env.STORAGE_PROVIDER,
      APPWRITE_ENDPOINT: process.env.APPWRITE_ENDPOINT,
      APPWRITE_PROJECT_ID: process.env.APPWRITE_PROJECT_ID,
      APPWRITE_BUCKET_ID: process.env.APPWRITE_BUCKET_ID,
      APPWRITE_API_KEY: process.env.APPWRITE_API_KEY,
      STORAGE_BUCKET: process.env.STORAGE_BUCKET,
      STORAGE_ACCESS_KEY: process.env.STORAGE_ACCESS_KEY,
      STORAGE_SECRET_KEY: process.env.STORAGE_SECRET_KEY,
    };

    try {
      resetMediaStorageService();

      // 1. Valid Appwrite configuration (including uppercase/whitespace) selects Appwrite driver
      process.env.STORAGE_PROVIDER = ' APPWRITE ';
      process.env.APPWRITE_ENDPOINT = 'https://cloud.appwrite.io/v1';
      process.env.APPWRITE_PROJECT_ID = 'proj-test-123';
      process.env.APPWRITE_BUCKET_ID = 'bucket-test-456';
      process.env.APPWRITE_API_KEY = 'secret-appwrite-key-never-leak';

      const appwriteSvc = getMediaStorageService();
      expect(appwriteSvc.provider).toBe('appwrite');

      const appwriteHealth = await request(app).get('/api/health');
      expect(appwriteHealth.status).toBe(200);
      expect(appwriteHealth.body.services.storage.provider).toBe('appwrite');
      expect(appwriteHealth.body.services.storage.activeDriver).toBe('appwrite');
      expect(appwriteHealth.body.services.storage.valid).toBe(true);
      expect(appwriteHealth.body.services.storage.fallbackActive).toBe(false);
      expect(appwriteHealth.body.services.storage.diagnostic).toBeNull();
      expect(JSON.stringify(appwriteHealth.body)).not.toContain('secret-appwrite-key-never-leak');

      // 2. Incomplete Appwrite configuration refuses silent local fallback and exposes non-secret diagnostics
      process.env.APPWRITE_ENDPOINT = 'https://<REGION>.cloud.appwrite.io/v1';
      delete process.env.APPWRITE_API_KEY;
      resetMediaStorageService();

      const unconfAppwriteSvc = getMediaStorageService();
      expect(unconfAppwriteSvc.provider).toBe('appwrite');

      const unconfHealth = await request(app).get('/api/health');
      expect(unconfHealth.body.services.storage.provider).toBe('appwrite');
      expect(unconfHealth.body.services.storage.activeDriver).toBe('unconfigured');
      expect(unconfHealth.body.services.storage.valid).toBe(false);
      expect(unconfHealth.body.services.storage.fallbackActive).toBe(false);
      expect(unconfHealth.body.services.storage.appwriteEndpointHasPlaceholder).toBe(true);
      expect(unconfHealth.body.services.storage.appwriteMissingVars).toContain('APPWRITE_API_KEY');
      expect(unconfHealth.body.services.storage.diagnostic).toMatch(/Local fallback is disabled/i);

      // 3. Incomplete S3 falls back to local in BOTH MediaStorageService and /api/health
      process.env.STORAGE_PROVIDER = 's3';
      delete process.env.STORAGE_BUCKET;
      delete process.env.STORAGE_ACCESS_KEY;
      delete process.env.STORAGE_SECRET_KEY;
      resetMediaStorageService();

      expect(getMediaStorageService().provider).toBe('local');
      const s3Health = await request(app).get('/api/health');
      expect(s3Health.body.services.storage.provider).toBe('s3');
      expect(s3Health.body.services.storage.activeDriver).toBe('local');
      expect(s3Health.body.services.storage.valid).toBe(false);
      expect(s3Health.body.services.storage.fallbackActive).toBe(true);
      expect(s3Health.body.services.storage.diagnostic).toMatch(/S3 storage requested/i);

      // 4. Unimplemented Cloudinary falls back to local in BOTH MediaStorageService and /api/health
      process.env.STORAGE_PROVIDER = 'cloudinary';
      resetMediaStorageService();

      expect(getMediaStorageService().provider).toBe('local');
      const cloudHealth = await request(app).get('/api/health');
      expect(cloudHealth.body.services.storage.provider).toBe('cloudinary');
      expect(cloudHealth.body.services.storage.activeDriver).toBe('local');
      expect(cloudHealth.body.services.storage.valid).toBe(false);
      expect(cloudHealth.body.services.storage.fallbackActive).toBe(true);
      expect(cloudHealth.body.services.storage.diagnostic).toMatch(/Cloudinary storage/i);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetMediaStorageService();
    }
  });
});

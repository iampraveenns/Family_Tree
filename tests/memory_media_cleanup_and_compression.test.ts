import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../server/src/app.ts';
import { User } from '../server/src/models/User.ts';
import { Family } from '../server/src/models/Family.ts';
import { FamilyMembership } from '../server/src/models/FamilyMembership.ts';
import { FamilyMember } from '../server/src/models/FamilyMember.ts';
import { Memory } from '../server/src/models/Memory.ts';
import { Media } from '../server/src/models/Media.ts';
import { mediaRepository } from '../server/src/repositories/mediaRepository.ts';
import { SecurityUtils } from '../server/src/utils/security.ts';
import { ValidationError } from '../server/src/utils/errors.ts';
import {
  Role,
  UserStatus,
  DEFAULT_ROLE_PERMISSIONS,
  MemoryType,
  MemoryVisibility,
} from '../server/src/constants/index.ts';
import {
  AppwriteStorageService,
  type IAppwriteStorageClient,
} from '../server/src/services/storage/AppwriteStorageService.ts';
import {
  setMediaStorageService,
  resetMediaStorageService,
} from '../server/src/services/storage/MediaStorageService.ts';
import {
  mediaProcessingService,
  MAX_IMAGE_TARGET_BYTES,
  MAX_VIDEO_TARGET_BYTES,
  verifyMagicBytes,
} from '../server/src/services/mediaProcessingService.ts';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

const TINY_PNG_ALT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNkYGBgYGBgZGBgYAAAAFAAAZ7K7tEAAAAASUVORK5CYII=',
  'base64'
);

function createMockAppwriteClient() {
  const store = new Map<string, { buffer: Buffer; permissions?: string[]; bucketId: string }>();
  const deletedFileIds: string[] = [];
  let deleteMode: 'normal' | '404' | '500' = 'normal';

  const client: IAppwriteStorageClient = {
    async createFile({ bucketId, fileId, file, permissions }) {
      let rawBuffer: Buffer;
      if (file && typeof file.toUint8Array === 'function') {
        rawBuffer = Buffer.from(await file.toUint8Array());
      } else if (Buffer.isBuffer(file)) {
        rawBuffer = file;
      } else {
        rawBuffer = Buffer.from('mock');
      }
      store.set(fileId, { buffer: rawBuffer, permissions, bucketId });
      return { $id: fileId, bucketId, sizeOriginal: rawBuffer.length };
    },
    async getFile({ fileId }) {
      const entry = store.get(fileId);
      if (!entry) {
        const err: any = new Error('File not found');
        err.code = 404;
        err.type = 'storage_file_not_found';
        throw err;
      }
      return { $id: fileId, sizeOriginal: entry.buffer.length };
    },
    async getFileDownload({ fileId }) {
      const entry = store.get(fileId);
      if (!entry) {
        const err: any = new Error('File not found');
        err.code = 404;
        err.type = 'storage_file_not_found';
        throw err;
      }
      return entry.buffer;
    },
    async getFileView({ fileId }) {
      const entry = store.get(fileId);
      if (!entry) {
        const err: any = new Error('File not found');
        err.code = 404;
        err.type = 'storage_file_not_found';
        throw err;
      }
      return entry.buffer;
    },
    async deleteFile({ fileId }) {
      if (deleteMode === '404') {
        const err: any = new Error('File could not be found');
        err.code = 404;
        err.type = 'storage_file_not_found';
        throw err;
      }
      if (deleteMode === '500') {
        const err: any = new Error('Appwrite upstream unavailable');
        err.code = 500;
        throw err;
      }
      deletedFileIds.push(fileId);
      store.delete(fileId);
      return {};
    },
  };

  return {
    client,
    store,
    deletedFileIds,
    setDeleteMode(mode: 'normal' | '404' | '500') {
      deleteMode = mode;
    },
  };
}

describe('Family Memories Media Cleanup, Rollback & Compression Limits', () => {
  let mongoServer: MongoMemoryServer;
  let app: any;
  let mockAppwrite: ReturnType<typeof createMockAppwriteClient>;

  let familyAId: string;
  let familyBId: string;
  let adminAToken: string;
  let viewerAToken: string;
  let adminBToken: string;
  let adminAUserId: string;
  let legacyMemberId: string;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    app = createApp();

    const makeUser = async (email: string, name: string) => {
      const passwordHash = await SecurityUtils.hashPassword('StrongTestPass!123');
      const user = await User.create({
        email,
        displayName: name,
        passwordHash,
        status: UserStatus.ACTIVE,
        role: Role.VIEWER,
        tokenVersion: 0,
      });
      const token = SecurityUtils.generateAccessToken({
        _id: user._id.toString(),
        email: user.email,
        tokenVersion: user.tokenVersion,
      });
      return { user, token };
    };

    const adminA = await makeUser('cleanup-admin-a@example.com', 'Admin A');
    const viewerA = await makeUser('cleanup-viewer-a@example.com', 'Viewer A');
    const adminB = await makeUser('cleanup-admin-b@example.com', 'Admin B');
    adminAUserId = adminA.user._id.toString();
    adminAToken = adminA.token;
    viewerAToken = viewerA.token;
    adminBToken = adminB.token;

    const famA = await Family.create({ name: 'Family A Cleanup', createdBy: adminA.user._id });
    const famB = await Family.create({ name: 'Family B Cleanup', createdBy: adminB.user._id });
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

    const legacyMember = await FamilyMember.create({
      familyId: famA._id,
      firstName: 'Legacy',
      lastName: 'Base64',
      gender: 'FEMALE',
      dateOfBirth: '1945-05-01',
      isLiving: true,
      profilePhoto: TINY_PNG_DATA_URL,
      profilePhotoStorageProvider: 'base64',
      createdBy: adminA.user._id,
    });
    legacyMemberId = legacyMember._id.toString();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    mockAppwrite = createMockAppwriteClient();
    setMediaStorageService(
      new AppwriteStorageService({
        bucketId: 'familyroots-media',
        client: mockAppwrite.client,
      })
    );
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    resetMediaStorageService();
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('treats already-missing Appwrite files (404 / storage_file_not_found) as idempotent and rethrows real errors', async () => {
    const svc = new AppwriteStorageService({
      bucketId: 'familyroots-media',
      client: mockAppwrite.client,
    });

    mockAppwrite.setDeleteMode('404');
    await expect(svc.deleteFile('appwrite:missing-file-id')).resolves.toBeUndefined();

    mockAppwrite.setDeleteMode('500');
    await expect(svc.deleteFile('appwrite:broken-file-id')).rejects.toThrow('Appwrite upstream unavailable');
  });

  it('deletes single memory media via nested route, removes Appwrite primary & thumbnail, unlinks coverMediaId, and enforces tenant isolation', async () => {
    const mem = await Memory.create({
      familyId: familyAId,
      title: 'Wedding Photo',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.PRIVATE,
      createdBy: adminAUserId,
    });

    const uploadRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG, { filename: 'wedding.png', contentType: 'image/png' });

    expect(uploadRes.status).toBe(201);
    const mediaId = uploadRes.body.data.id;
    const primaryFileId = uploadRes.body.data.appwriteFileId;
    const thumbFileId = uploadRes.body.data.appwriteThumbnailFileId;
    expect(mockAppwrite.store.has(primaryFileId)).toBe(true);
    if (thumbFileId) {
      expect(mockAppwrite.store.has(thumbFileId)).toBe(true);
    }

    // Viewer A cannot delete private media created by Admin A
    const viewerDeleteRes = await request(app)
      .delete(`/api/families/${familyAId}/memories/${mem._id.toString()}/media/${mediaId}`)
      .set('Authorization', `Bearer ${viewerAToken}`);
    expect(viewerDeleteRes.status).toBe(403);

    // Admin B (other tenant) cannot access or delete Family A memory or media
    const crossListRes = await request(app)
      .get(`/api/families/${familyAId}/memories`)
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(crossListRes.status).toBe(403);

    const crossDeleteRes = await request(app)
      .delete(`/api/families/${familyAId}/memories/${mem._id.toString()}/media/${mediaId}`)
      .set('Authorization', `Bearer ${adminBToken}`);
    expect(crossDeleteRes.status).toBe(403);

    // Admin A deletes the media cleanly
    const deleteRes = await request(app)
      .delete(`/api/families/${familyAId}/memories/${mem._id.toString()}/media/${mediaId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(deleteRes.status).toBe(200);

    expect(await Media.findById(mediaId)).toBeNull();
    expect(mockAppwrite.store.has(primaryFileId)).toBe(false);
    if (thumbFileId) {
      expect(mockAppwrite.store.has(thumbFileId)).toBe(false);
    }

    const updatedMem = await Memory.findById(mem._id);
    expect(updatedMem?.coverMediaId).toBeNull();
  });

  it('keeps DB record intact when Appwrite delete throws a real 500 error', async () => {
    const mem = await Memory.create({
      familyId: familyAId,
      title: 'Protected Photo',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.FAMILY,
      createdBy: adminAUserId,
    });

    const uploadRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG, { filename: 'protected.png', contentType: 'image/png' });

    expect(uploadRes.status).toBe(201);
    const mediaId = uploadRes.body.data.id;

    mockAppwrite.setDeleteMode('500');
    const failDeleteRes = await request(app)
      .delete(`/api/media/${mediaId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(failDeleteRes.status).toBeGreaterThanOrEqual(500);
    expect(await Media.findById(mediaId)).not.toBeNull();
  });

  it('deletes all Appwrite media when deleting a memory without touching legacy Base64 profile photos', async () => {
    const mem = await Memory.create({
      familyId: familyAId,
      title: 'Reunion Album',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.FAMILY,
      createdBy: adminAUserId,
    });

    const upload1 = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG, { filename: 'reunion1.png', contentType: 'image/png' });
    const upload2 = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG_ALT, { filename: 'reunion2.png', contentType: 'image/png' });

    expect(upload1.status).toBe(201);
    expect(upload2.status).toBe(201);
    expect(mockAppwrite.store.size).toBeGreaterThanOrEqual(2);

    const delRes = await request(app)
      .delete(`/api/families/${familyAId}/memories/${mem._id.toString()}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.deletedMediaCount).toBe(2);

    // Every Appwrite object for that memory is removed
    expect(mockAppwrite.store.size).toBe(0);
    expect(await Media.countDocuments({ memoryId: mem._id })).toBe(0);

    // Legacy Base64 profile photo remains untouched
    const legacy = await FamilyMember.findById(legacyMemberId);
    expect(legacy?.profilePhoto).toBe(TINY_PNG_DATA_URL);
  });

  it('rolls back newly uploaded Appwrite files when MongoDB persistence fails', async () => {
    const mem = await Memory.create({
      familyId: familyAId,
      title: 'Rollback Test Memory',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.FAMILY,
      createdBy: adminAUserId,
    });

    vi.spyOn(mediaRepository, 'create').mockRejectedValueOnce(new Error('Simulated Mongo write failure'));

    const res = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG, { filename: 'rollback.png', contentType: 'image/png' });

    expect(res.status).toBeGreaterThanOrEqual(500);
    // All newly uploaded Appwrite objects were automatically cleaned up
    expect(mockAppwrite.store.size).toBe(0);
    expect(mockAppwrite.deletedFileIds.length).toBeGreaterThanOrEqual(1);
    expect(await Media.countDocuments({ memoryId: mem._id })).toBe(0);
  });

  it('replaces memory media safely: deletes superseded Appwrite file only on success, and keeps old file on DB failure', async () => {
    const mem = await Memory.create({
      familyId: familyAId,
      title: 'Replaceable Memory',
      memoryType: MemoryType.PHOTO,
      visibility: MemoryVisibility.FAMILY,
      createdBy: adminAUserId,
    });

    const firstRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .attach('file', TINY_PNG, { filename: 'first.png', contentType: 'image/png' });
    expect(firstRes.status).toBe(201);
    const oldMediaId = firstRes.body.data.id;
    const oldFileId = firstRes.body.data.appwriteFileId;
    expect(mockAppwrite.store.has(oldFileId)).toBe(true);

    // Fail DB write on replacement -> new file rolled back, old file preserved
    vi.spyOn(mediaRepository, 'create').mockRejectedValueOnce(new Error('Simulated DB error during replace'));
    const failedReplaceRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .field('replaceMediaId', oldMediaId)
      .attach('file', TINY_PNG_ALT, { filename: 'second-fail.png', contentType: 'image/png' });

    expect(failedReplaceRes.status).toBeGreaterThanOrEqual(500);
    expect(mockAppwrite.store.has(oldFileId)).toBe(true);
    expect(await Media.findById(oldMediaId)).not.toBeNull();

    // Succeed replacement -> old file & DB doc cleaned up, cover updated to new media
    const okReplaceRes = await request(app)
      .post(`/api/families/${familyAId}/memories/${mem._id.toString()}/media`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .field('replaceMediaId', oldMediaId)
      .attach('file', TINY_PNG_ALT, { filename: 'second-ok.png', contentType: 'image/png' });

    expect(okReplaceRes.status).toBe(201);
    const newMediaId = okReplaceRes.body.data.id;
    const newFileId = okReplaceRes.body.data.appwriteFileId;

    expect(mockAppwrite.store.has(oldFileId)).toBe(false);
    expect(await Media.findById(oldMediaId)).toBeNull();
    expect(mockAppwrite.store.has(newFileId)).toBe(true);
    const updatedMem = await Memory.findById(mem._id);
    expect(updatedMem?.coverMediaId?.toString()).toBe(newMediaId);
  });

  it('compresses images larger than 1 MB down to <= 1 MB and rejects incompressible oversized buffers', async () => {
    // Generate noisy raw RGB image that compresses poorly as lossless PNG (> 1 MB)
    const width = 900;
    const height = 900;
    const noisyRaw = crypto.randomBytes(width * height * 3);
    const bigPng = await sharp(noisyRaw, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();

    expect(bigPng.length).toBeGreaterThan(MAX_IMAGE_TARGET_BYTES);

    const compressed = await mediaProcessingService.compressImageBuffer(bigPng, 'image/png');
    expect(compressed.buffer.length).toBeLessThanOrEqual(MAX_IMAGE_TARGET_BYTES);
    expect(verifyMagicBytes(compressed.buffer, compressed.mimeType)).toBe(true);

    // Corrupt oversized buffer must fail with a clear ValidationError instead of uploading raw bytes
    const corruptOversized = Buffer.alloc(MAX_IMAGE_TARGET_BYTES + 1024, 0xff);
    await expect(
      mediaProcessingService.compressImageBuffer(corruptOversized, 'image/jpeg')
    ).rejects.toThrow(ValidationError);
  });

  it('rolls back orphan Memory created by POST /api/memories when media upload fails validation', async () => {
    const beforeCount = await Memory.countDocuments({ familyId: familyAId });
    const corruptOversizedJpg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(MAX_IMAGE_TARGET_BYTES + 2048, 0xab),
    ]);

    const res = await request(app)
      .post('/api/memories')
      .set('Authorization', `Bearer ${adminAToken}`)
      .field('familyId', familyAId)
      .field('title', 'Orphan Should Rollback')
      .attach('file', corruptOversizedJpg, { filename: 'bad-big.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(400);
    expect(await Memory.countDocuments({ familyId: familyAId })).toBe(beforeCount);
    expect(mockAppwrite.store.size).toBe(0);
  });

  it('compresses synthetic > 5 MB video down to <= 5 MB with ffmpeg and rejects oversized video if ffmpeg is unavailable', async () => {
    const hasFfmpeg = mediaProcessingService.checkFFmpegAvailability();
    expect(hasFfmpeg).toBe(true);

    const tmpVid = path.join(os.tmpdir(), `fr_test_big_vid_${Date.now()}.mp4`);
    try {
      // Generate a 4-second noisy 720p video with high bitrate (> 5 MB)
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-f', 'lavfi',
          '-i', 'testsrc2=size=1280x720:rate=24:duration=4',
          '-f', 'lavfi',
          '-i', 'sine=frequency=440:duration=4',
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-b:v', '12000k',
          '-minrate', '12000k',
          '-maxrate', '12000k',
          '-bufsize', '12000k',
          '-c:a', 'aac',
          '-b:a', '128k',
          '-shortest',
          tmpVid,
        ],
        { stdio: 'ignore', timeout: 30000 }
      );

      const bigVid = await fs.promises.readFile(tmpVid);
      expect(bigVid.length).toBeGreaterThan(MAX_VIDEO_TARGET_BYTES);

      const compressed = await mediaProcessingService.compressVideoBuffer(bigVid, '.mp4', 'video/mp4');
      expect(compressed.mimeType).toBe('video/mp4');
      expect(compressed.buffer.length).toBeLessThanOrEqual(MAX_VIDEO_TARGET_BYTES);
      expect(verifyMagicBytes(compressed.buffer, 'video/mp4')).toBe(true);

      // Verify rejection when FFmpeg is unavailable for an oversized video
      vi.spyOn(mediaProcessingService, 'checkFFmpegAvailability').mockReturnValueOnce(false);
      await expect(
        mediaProcessingService.compressVideoBuffer(bigVid, '.mp4', 'video/mp4')
      ).rejects.toThrow(ValidationError);
    } finally {
      if (fs.existsSync(tmpVid)) {
        await fs.promises.unlink(tmpVid).catch(() => {});
      }
    }
  }, 60000);
});

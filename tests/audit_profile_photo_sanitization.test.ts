import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Types } from 'mongoose';
import { database } from '../server/src/config/database.ts';
import { AuditAction } from '../server/src/constants/index.ts';
import { AuditLog } from '../server/src/models/AuditLog.ts';
import { Family } from '../server/src/models/Family.ts';
import { FamilyMember } from '../server/src/models/FamilyMember.ts';
import { auditService } from '../server/src/services/auditService.ts';
import { memberService } from '../server/src/services/memberService.ts';

const SAMPLE_BASE64_PHOTO =
  'data:image/jpeg;base64,' + 'A'.repeat(4096);
const UPDATED_BASE64_PHOTO =
  'data:image/png;base64,' + 'B'.repeat(4096);

describe('Audit Log Sanitization & Profile Photo Exclusion', () => {
  const originalMongoUri = process.env.MONGODB_URI;
  const originalNodeEnv = process.env.NODE_ENV;
  let familyId: string;
  let actorUserId: string;

  beforeAll(async () => {
    await database.disconnect();
    process.env.NODE_ENV = 'test';
    delete process.env.MONGODB_URI;
    await database.connect();

    actorUserId = new Types.ObjectId().toString();
    const family = await Family.create({
      name: 'Audit Test Family',
      description: 'Isolated test tree for audit log sanitization',
      createdBy: new Types.ObjectId(actorUserId),
    });
    familyId = family._id.toString();
  }, 20000);

  afterAll(async () => {
    await database.disconnect();
    if (originalMongoUri === undefined) {
      delete process.env.MONGODB_URI;
    } else {
      process.env.MONGODB_URI = originalMongoUri;
    }
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('excludes profilePhoto Base64 string and sets profilePhotoUpdated: true on member creation', async () => {
    const member = await memberService.createMember(
      familyId,
      {
        firstName: 'Aarav',
        lastName: 'Nair',
        dateOfBirth: '1988-04-12',
        gender: 'MALE',
        profilePhoto: SAMPLE_BASE64_PHOTO,
      },
      { userId: actorUserId }
    );

    expect(member.profilePhoto).toBe(SAMPLE_BASE64_PHOTO);

    const log = await AuditLog.findOne({
      familyId: new Types.ObjectId(familyId),
      action: AuditAction.MEMBER_CREATED,
      entityId: member._id.toString(),
    }).lean();

    expect(log).toBeTruthy();
    expect(log!.metadata).toBeDefined();
    expect(log!.metadata!.profilePhoto).toBeUndefined();
    expect(log!.metadata!.profilePhotoUpdated).toBe(true);
    expect(log!.metadata!.displayName).toBe('Aarav Nair');
    expect(JSON.stringify(log!.metadata)).not.toContain('data:image/');
    expect(JSON.stringify(log!.metadata)).not.toContain('AAAA');
  });

  it('excludes profilePhoto Base64 string, records profilePhotoUpdated: true, and preserves other fields on member update', async () => {
    const created = await FamilyMember.create({
      familyId: new Types.ObjectId(familyId),
      firstName: 'Meera',
      lastName: 'Nair',
      displayName: 'Meera Nair',
      dateOfBirth: '1991-09-10',
      gender: 'FEMALE',
      profilePhoto: '',
    });

    const updated = await memberService.updateMember(
      familyId,
      created._id.toString(),
      {
        profilePhoto: UPDATED_BASE64_PHOTO,
        location: 'Kochi, Kerala',
        occupation: 'Archivist',
        biography: 'Preserves family manuscripts.',
      },
      { userId: actorUserId }
    );

    expect(updated.profilePhoto).toBe(UPDATED_BASE64_PHOTO);
    expect(updated.location).toBe('Kochi, Kerala');

    const log = await AuditLog.findOne({
      familyId: new Types.ObjectId(familyId),
      action: AuditAction.MEMBER_UPDATED,
      entityId: created._id.toString(),
    })
      .sort({ createdAt: -1 })
      .lean();

    expect(log).toBeTruthy();
    expect(log!.metadata).toBeDefined();
    expect(log!.metadata!.profilePhoto).toBeUndefined();
    expect(log!.metadata!.profilePhotoUpdated).toBe(true);
    expect(log!.metadata!.location).toBe('Kochi, Kerala');
    expect(log!.metadata!.occupation).toBe('Archivist');
    expect(log!.metadata!.biography).toBe('Preserves family manuscripts.');
    expect(JSON.stringify(log!.metadata)).not.toContain('data:image/');
    expect(JSON.stringify(log!.metadata)).not.toContain('BBBB');
  });

  it('does not record profilePhoto or false profilePhotoUpdated when photo is unchanged', async () => {
    const created = await FamilyMember.create({
      familyId: new Types.ObjectId(familyId),
      firstName: 'Kiran',
      lastName: 'Nair',
      displayName: 'Kiran Nair',
      dateOfBirth: '1985-01-20',
      gender: 'MALE',
      profilePhoto: SAMPLE_BASE64_PHOTO,
    });

    await memberService.updateMember(
      familyId,
      created._id.toString(),
      {
        profilePhoto: SAMPLE_BASE64_PHOTO,
        occupation: 'Engineer',
      },
      { userId: actorUserId }
    );

    const log = await AuditLog.findOne({
      familyId: new Types.ObjectId(familyId),
      action: AuditAction.MEMBER_UPDATED,
      entityId: created._id.toString(),
    })
      .sort({ createdAt: -1 })
      .lean();

    expect(log).toBeTruthy();
    expect(log!.metadata!.profilePhoto).toBeUndefined();
    expect(log!.metadata!.profilePhotoUpdated).toBeUndefined();
    expect(log!.metadata!.occupation).toBe('Engineer');
    expect(JSON.stringify(log!.metadata)).not.toContain('data:image/');
  });

  it('sanitizes Base64 images, raw Base64 blobs, binary buffers, and nested profilePhoto across all auditService.log calls', async () => {
    const entityId = new Types.ObjectId().toString();
    const sampleDate = new Date('2025-05-01T00:00:00.000Z');

    await auditService.log(
      familyId,
      actorUserId,
      AuditAction.EVENT_UPDATED,
      'FamilyEvent',
      entityId,
      {
        title: 'Reunion Gala',
        eventDate: sampleDate,
        password: 'super-secret-password',
        nested: {
          profilePhoto: SAMPLE_BASE64_PHOTO,
          notes: 'Keep photo out of audit metadata',
        },
        inlineVideoDataUri: 'data:video/mp4;base64,' + 'C'.repeat(3000),
        rawBase64Blob: 'D'.repeat(3000),
        binaryPayload: Buffer.from('raw-binary-content'),
        normalUrl: 'https://example.com/heritage/cover.webp',
      }
    );

    const log = await AuditLog.findOne({
      familyId: new Types.ObjectId(familyId),
      action: AuditAction.EVENT_UPDATED,
      entityId,
    }).lean();

    expect(log).toBeTruthy();
    expect(log!.metadata!.title).toBe('Reunion Gala');
    expect(new Date(log!.metadata!.eventDate as Date).toISOString()).toBe(sampleDate.toISOString());
    expect(log!.metadata!.password).toBe('[REDACTED]');
    expect(log!.metadata!.normalUrl).toBe('https://example.com/heritage/cover.webp');
    expect((log!.metadata!.nested as Record<string, unknown>).profilePhoto).toBeUndefined();
    expect((log!.metadata!.nested as Record<string, unknown>).profilePhotoUpdated).toBe(true);
    expect((log!.metadata!.nested as Record<string, unknown>).notes).toBe('Keep photo out of audit metadata');
    expect(log!.metadata!.inlineVideoDataUri).toBe('[BASE64_MEDIA_OMITTED]');
    expect(log!.metadata!.rawBase64Blob).toBe('[BASE64_MEDIA_OMITTED]');
    expect(log!.metadata!.binaryPayload).toBe('[BINARY_DATA_OMITTED]');
    expect(JSON.stringify(log!.metadata)).not.toContain('AAAA');
    expect(JSON.stringify(log!.metadata)).not.toContain('CCCC');
    expect(JSON.stringify(log!.metadata)).not.toContain('DDDD');
  });
});

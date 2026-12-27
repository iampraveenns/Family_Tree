/**
 * Non-destructive migration script: moves legacy Base64 profile photos from MongoDB
 * to private Appwrite Cloud Storage.
 *
 * Safety guarantees:
 * - Dry-run by default. Pass `--apply` to upload files and update member references.
 * - Never deletes any existing media documents or local files.
 * - Compresses photos over 1 MB before uploading and rolls back Appwrite uploads if DB writes fail.
 *
 * Usage:
 *   npx tsx server/src/scripts/migrateBase64PhotosToAppwrite.ts          # dry run
 *   npx tsx server/src/scripts/migrateBase64PhotosToAppwrite.ts --apply  # execute migration
 */
import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { database } from '../config/database.ts';
import { getAppwriteDiagnostics } from '../config/index.ts';
import { FamilyMember } from '../models/FamilyMember.ts';
import { Media } from '../models/Media.ts';
import { User } from '../models/User.ts';
import { AppwriteStorageService } from '../services/storage/AppwriteStorageService.ts';
import { mediaProcessingService, MAX_IMAGE_TARGET_BYTES } from '../services/mediaProcessingService.ts';
import { MediaProcessingStatus, MemoryStatus, MemoryVisibility } from '../constants/index.ts';

const APPLY = process.argv.includes('--apply');

function parseDataUrl(dataUrl: string): { buffer: Buffer; mimeType: string; ext: string } | null {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const base64Body = match[2].replace(/\s+/g, '');
  const buffer = Buffer.from(base64Body, 'base64');
  if (buffer.length === 0) return null;
  const extMap: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
  };
  return { buffer, mimeType, ext: extMap[mimeType] || '.png' };
}

async function run() {
  await database.connect();

  const candidates = await FamilyMember.find({
    profilePhoto: { $regex: /^data:image\//i },
  }).lean();

  console.log(`Found ${candidates.length} member(s) with legacy Base64 profile photos.`);

  if (!APPLY) {
    for (const member of candidates) {
      const parsed = parseDataUrl(member.profilePhoto || '');
      console.log(
        `[DRY RUN] Member ${member._id} (${member.firstName} ${member.lastName}): ` +
          `${parsed ? `${parsed.mimeType}, ${parsed.buffer.length} bytes` : 'unparseable data URL'}`
      );
    }
    console.log('Dry run complete. Re-run with --apply once APPWRITE_* variables are configured.');
    await mongoose.disconnect();
    return;
  }

  const diag = getAppwriteDiagnostics(process.env);
  if (!diag.configured) {
    throw new Error(
      `Cannot run migration with --apply: Appwrite is not configured (missing: ${diag.missingVars.join(', ') || 'none'}, endpointValid: ${diag.endpointValid}).`
    );
  }

  const appwrite = new AppwriteStorageService();
  const fallbackUser = await User.findOne().select('_id').lean();
  let migratedCount = 0;
  let skippedCount = 0;

  for (const member of candidates) {
    const parsed = parseDataUrl(member.profilePhoto || '');
    if (!parsed) {
      console.warn(`[SKIP] Member ${member._id}: invalid Base64 image data URI`);
      skippedCount++;
      continue;
    }

    let activeBuffer = parsed.buffer;
    let activeMime = parsed.mimeType;
    let activeExt = parsed.ext;

    if (activeBuffer.length > MAX_IMAGE_TARGET_BYTES) {
      const compressed = await mediaProcessingService.compressImageBuffer(
        activeBuffer,
        activeMime,
        MAX_IMAGE_TARGET_BYTES
      );
      activeBuffer = compressed.buffer;
      activeMime = compressed.mimeType;
      activeExt = activeMime === 'image/webp' ? '.webp' : activeMime === 'image/jpeg' ? '.jpg' : activeExt;
    }

    const sha256Checksum = crypto.createHash('sha256').update(activeBuffer).digest('hex');
    const logicalKey = `families/${member.familyId}/members/${member._id}/migrated_${Date.now()}${activeExt}`;
    const safeName = `migrated_profile_${member._id}${activeExt}`;

    const uploadRes = await appwrite.uploadFileWithMetadata(
      logicalKey,
      activeBuffer,
      activeMime,
      safeName
    );

    let mediaDoc: any;
    try {
      const uploaderId =
        member.linkedUserId ||
        (Types.ObjectId.isValid(String(member.createdBy)) ? new Types.ObjectId(String(member.createdBy)) : undefined) ||
        fallbackUser?._id;

      if (!uploaderId) {
        throw new Error('Could not resolve an uploadedBy user ID for migrated media metadata.');
      }

      mediaDoc = await Media.create({
        familyId: member.familyId,
        memberId: member._id,
        mediaCategory: 'PROFILE_PHOTO',
        storageProvider: 'appwrite',
        appwriteFileId: uploadRes.fileId,
        appwriteBucketId: uploadRes.bucketId,
        uploadedBy: uploaderId,
        originalFileName: safeName,
        storageKey: uploadRes.storageKey,
        mimeType: activeMime,
        fileSize: activeBuffer.length,
        sha256Checksum,
        processingStatus: MediaProcessingStatus.READY,
        visibility:
          member.privacySettings?.visibility === 'PRIVATE'
            ? MemoryVisibility.PRIVATE
            : MemoryVisibility.FAMILY,
        status: MemoryStatus.ACTIVE,
      });

      await FamilyMember.updateOne(
        { _id: member._id },
        {
          $set: {
            profilePhoto: `/api/media/${mediaDoc._id.toString()}/view`,
            profilePhotoMediaId: mediaDoc._id,
            profilePhotoFileId: uploadRes.fileId,
            profilePhotoStorageProvider: 'appwrite',
          },
        }
      );
    } catch (dbErr) {
      if (mediaDoc?._id) {
        await Media.findByIdAndDelete(mediaDoc._id).catch(() => {});
      }
      await appwrite.deleteFile(uploadRes.storageKey).catch(() => {});
      throw dbErr;
    }

    console.log(
      `[MIGRATED] Member ${member._id} -> Media ${mediaDoc._id} (${activeBuffer.length} bytes, Appwrite fileId: ${uploadRes.fileId})`
    );
    migratedCount++;
  }

  console.log(`Migration finished. Migrated: ${migratedCount}, Skipped: ${skippedCount}. No existing media deleted.`);
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error('Migration failed:', err?.message || err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});

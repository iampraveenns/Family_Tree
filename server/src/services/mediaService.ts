import { Readable } from 'stream';
import { Types } from 'mongoose';
import { mediaRepository } from '../repositories/mediaRepository.ts';
import { memoryRepository } from '../repositories/memoryRepository.ts';
import { membershipRepository } from '../repositories/membershipRepository.ts';
import { memberRepository } from '../repositories/memberRepository.ts';
import { userRepository } from '../repositories/userRepository.ts';
import { FamilyMember } from '../models/FamilyMember.ts';
import { Media } from '../models/Media.ts';
import { mediaProcessingService } from './mediaProcessingService.ts';
import {
  getMediaStorageService,
  getLegacyLocalStorageService,
} from './storage/MediaStorageService.ts';
import { authorizationService } from './authorizationService.ts';
import { auditService } from './auditService.ts';
import { logger } from '../utils/logger.ts';
import {
  AuditAction,
  Permission,
  MemoryType,
  MemoryVisibility,
  normalizeRole,
  Role,
} from '../constants/index.ts';
import {
  NotFoundError,
  ForbiddenError,
  ValidationError,
  UnauthorizedError,
} from '../utils/errors.ts';

function isAdminRole(role?: string): boolean {
  const normalized = normalizeRole(role);
  return (
    normalized === Role.SUPER_ADMIN ||
    normalized === Role.ADMIN ||
    normalized === Role.FAMILY_OWNER ||
    normalized === Role.FAMILY_ADMIN
  );
}

async function isUserSuperAdmin(userId: string): Promise<boolean> {
  const user = await userRepository.findById(userId);
  return normalizeRole(user?.role) === Role.SUPER_ADMIN;
}

export class MediaService {
  private buildMediaUrls(media: any) {
    const storageService = getMediaStorageService();
    const id = media._id.toString();
    const streamUrl = storageService.generateSignedUrl(id, { isThumbnail: false, purpose: 'stream' });
    const viewUrl = storageService.generateSignedUrl(id, { isThumbnail: false, purpose: 'view' });
    const downloadUrl = storageService.generateSignedUrl(id, { isThumbnail: false, purpose: 'download' });
    const thumbnailUrl = media.thumbnailStorageKey
      ? storageService.generateSignedUrl(id, { isThumbnail: true, purpose: 'thumbnail' })
      : undefined;
    return { streamUrl, viewUrl, downloadUrl, thumbnailUrl };
  }

  private isAppwriteBacked(media: {
    storageProvider?: string;
    appwriteFileId?: string;
    appwriteThumbnailFileId?: string;
    storageKey?: string;
  }): boolean {
    return Boolean(
      media.appwriteFileId ||
      media.appwriteThumbnailFileId ||
      media.storageProvider === 'appwrite' ||
      media.storageKey?.startsWith('appwrite:')
    );
  }

  private getAppwriteKeysForCleanup(media: {
    storageProvider?: string;
    appwriteFileId?: string;
    appwriteThumbnailFileId?: string;
    storageKey?: string;
    thumbnailStorageKey?: string;
  }): string[] {
    if (!this.isAppwriteBacked(media)) {
      return [];
    }
    const keys: string[] = [];
    const primaryKey = media.appwriteFileId
      ? `appwrite:${media.appwriteFileId}`
      : media.storageKey;
    if (primaryKey && !primaryKey.startsWith('data:') && !/^https?:\/\//i.test(primaryKey)) {
      keys.push(primaryKey);
    }
    const thumbKey = media.appwriteThumbnailFileId
      ? `appwrite:${media.appwriteThumbnailFileId}`
      : media.thumbnailStorageKey;
    if (thumbKey && !thumbKey.startsWith('data:') && !/^https?:\/\//i.test(thumbKey)) {
      keys.push(thumbKey);
    }
    return Array.from(new Set(keys));
  }

  private async rollbackUploadedKeys(keys: string[], context: string): Promise<void> {
    if (keys.length === 0) return;
    const storageService = getMediaStorageService();
    for (const key of keys) {
      try {
        await storageService.deleteFile(key);
      } catch (cleanupErr) {
        logger.error({ key, context, cleanupErr }, 'Failed to roll back uploaded media file from storage');
      }
    }
  }

  /**
   * Uploads a profile photo or memory media file directly to Appwrite Cloud Storage
   * and persists only file metadata and Appwrite file IDs in MongoDB.
   */
  async uploadStandaloneMedia(params: {
    familyId: string;
    actorUserId: string;
    file: Express.Multer.File;
    purpose?: 'PROFILE_PHOTO' | 'MEMORY';
    memberId?: string;
    memoryId?: string;
    visibility?: MemoryVisibility;
  }) {
    const { familyId, actorUserId, file, memberId, memoryId } = params;
    const purpose = (params.purpose || (memoryId ? 'MEMORY' : 'PROFILE_PHOTO')).toUpperCase() as
      | 'PROFILE_PHOTO'
      | 'MEMORY';

    if (!Types.ObjectId.isValid(familyId)) {
      throw new ValidationError('Invalid familyId');
    }

    // If uploading to a memory, reuse the full memory media authorization & pipeline
    if (purpose === 'MEMORY' && memoryId) {
      return this.uploadMedia(familyId, memoryId, actorUserId, file);
    }

    // Verify active membership in this family
    const membership = await membershipRepository.findByUserAndFamily(actorUserId, familyId);
    const isSuper = await isUserSuperAdmin(actorUserId);
    if (!isSuper && (!membership || membership.status !== 'ACTIVE')) {
      throw new ForbiddenError('Active family membership is required to upload media');
    }

    let targetMember: any = null;
    if (memberId) {
      if (!Types.ObjectId.isValid(memberId)) {
        throw new ValidationError('Invalid memberId');
      }
      targetMember = await memberRepository.findById(memberId);
      if (!targetMember) {
        throw new NotFoundError('Family member not found');
      }
      if (targetMember.familyId.toString() !== familyId) {
        throw new ForbiddenError('Target member does not belong to this family space');
      }

      // Authorization check for editing target member's profile photo
      if (!isSuper && !isAdminRole(membership?.role)) {
        const isSelfNode =
          (targetMember.linkedUserId && targetMember.linkedUserId.toString() === actorUserId) ||
          (membership?.memberId && membership.memberId.toString() === targetMember._id.toString());
        const canEditMembers =
          Array.isArray(membership?.permissions) &&
          membership.permissions.includes(Permission.EDIT_MEMBER);
        if (!isSelfNode && !canEditMembers) {
          throw new ForbiddenError('Not authorized to upload a profile photo for this family member');
        }
      }
    } else if (!isSuper && membership) {
      // Creating/uploading a profile photo for a new member requires create/edit permission
      const perms = Array.isArray(membership.permissions) ? membership.permissions : [];
      const canUploadPhoto =
        isAdminRole(membership.role) ||
        perms.includes(Permission.CREATE_MEMBER) ||
        perms.includes(Permission.EDIT_MEMBER) ||
        perms.includes(Permission.UPLOAD_MEMORY);
      if (!canUploadPhoto) {
        throw new ForbiddenError('Insufficient permissions to upload profile photos');
      }
    }

    const processed = await mediaProcessingService.processProfilePhotoUpload(file, familyId, memberId);
    const resolvedVisibility =
      params.visibility ||
      (targetMember?.privacySettings?.visibility === 'PRIVATE'
        ? MemoryVisibility.PRIVATE
        : MemoryVisibility.FAMILY);

    let media: any;
    try {
      media = await mediaRepository.create({
        familyId: new Types.ObjectId(familyId),
        memberId: targetMember ? targetMember._id : undefined,
        mediaCategory: 'PROFILE_PHOTO',
        storageProvider: processed.storageProvider,
        appwriteFileId: processed.appwriteFileId,
        appwriteThumbnailFileId: processed.appwriteThumbnailFileId,
        appwriteBucketId: processed.appwriteBucketId,
        uploadedBy: new Types.ObjectId(actorUserId),
        originalFileName: processed.originalFileName,
        storageKey: processed.storageKey,
        mimeType: processed.mimeType,
        fileSize: processed.fileSize,
        sha256Checksum: processed.sha256Checksum,
        width: processed.width,
        height: processed.height,
        thumbnailStorageKey: processed.thumbnailStorageKey,
        processingStatus: processed.processingStatus,
        visibility: resolvedVisibility,
      });

      const stableViewUrl = `/api/media/${media._id.toString()}/view`;

      // If a memberId was provided, link the new Appwrite profile photo metadata to the member without deleting legacy media files
      if (targetMember) {
        await FamilyMember.findByIdAndUpdate(targetMember._id, {
          $set: {
            profilePhoto: stableViewUrl,
            profilePhotoMediaId: media._id,
            profilePhotoFileId: processed.appwriteFileId || '',
            profilePhotoStorageProvider: processed.storageProvider,
          },
        });
      }
    } catch (dbErr) {
      if (media?._id) {
        await mediaRepository.delete(media._id).catch(() => {});
      }
      await this.rollbackUploadedKeys(
        this.getAppwriteKeysForCleanup(processed),
        'uploadStandaloneMedia:dbFailure'
      );
      throw dbErr;
    }

    const urls = this.buildMediaUrls(media);
    const stableViewUrl = `/api/media/${media._id.toString()}/view`;

    await auditService.log(
      familyId,
      actorUserId,
      AuditAction.MEDIA_UPLOADED,
      'Media',
      media._id.toString(),
      {
        mediaCategory: 'PROFILE_PHOTO',
        memberId: targetMember ? targetMember._id.toString() : undefined,
        storageProvider: media.storageProvider,
        appwriteFileId: media.appwriteFileId,
        fileSize: media.fileSize,
        mimeType: media.mimeType,
      }
    );

    return {
      ...media.toObject(),
      id: media._id.toString(),
      mediaId: media._id.toString(),
      profilePhotoUrl: stableViewUrl,
      ...urls,
    };
  }

  async uploadMedia(
    familyId: string,
    memoryId: string,
    actorUserId: string,
    file: Express.Multer.File,
    options?: { replaceExisting?: boolean; replaceMediaId?: string }
  ) {
    const memory = await memoryRepository.findById(memoryId);
    if (!memory) {
      throw new NotFoundError('Memory not found');
    }

    if (memory.familyId.toString() !== familyId) {
      throw new ForbiddenError('Memory does not belong to this family space');
    }

    // RBAC: actor must be creator of the memory, or family admin, or have upload memory permission
    const memoryCreatedByStr =
      typeof memory.createdBy === 'object' && memory.createdBy !== null
        ? (memory.createdBy as any)._id?.toString() || (memory.createdBy as any).id?.toString() || memory.createdBy.toString()
        : memory.createdBy?.toString();
    const actorUserIdStr = actorUserId.toString();
    const isCreator = memoryCreatedByStr && memoryCreatedByStr === actorUserIdStr;

    let isAllowed = Boolean(isCreator);

    if (!isAllowed) {
      const authResult = await authorizationService.canManageMemory(
        actorUserId,
        familyId,
        memory,
        Permission.EDIT_MEMORY
      );
      isAllowed = authResult.allowed;

      if (!isAllowed) {
        // Allow if actor has UPLOAD_MEMORY permission in this family space
        const canUpload = await authorizationService.canCreateMemory(actorUserId, familyId);
        const canView = await authorizationService.canViewMemory(actorUserId, familyId, memory);
        if (canUpload.allowed && canView.allowed) {
          isAllowed = true;
        }
      }
    }

    if (!isAllowed) {
      throw new ForbiddenError('Not authorized to upload media to this memory');
    }

    // Identify any existing media records slated to be superseded only after the new upload & DB save succeed
    let supersededMedia: any[] = [];
    if (options?.replaceMediaId) {
      const targetOld = await mediaRepository.findById(options.replaceMediaId);
      if (!targetOld) {
        throw new NotFoundError('Target media to replace was not found');
      }
      if (targetOld.familyId.toString() !== familyId || targetOld.memoryId?.toString() !== memoryId) {
        throw new ForbiddenError('Target media does not belong to this memory');
      }
      supersededMedia = [targetOld];
    } else if (options?.replaceExisting) {
      supersededMedia = await mediaRepository.findByMemory(memoryId);
    }

    const supersededIds = new Set(supersededMedia.map((m) => m._id.toString()));

    // Pre-validate file
    mediaProcessingService.validateFile(file);

    // Duplicate detection (ignore superseded records when replacing)
    const sha256Checksum = mediaProcessingService.computeChecksum(file.buffer);
    const existingDup = await mediaRepository.findDuplicateInMemory(familyId, memoryId, sha256Checksum);
    if (existingDup && !supersededIds.has(existingDup._id.toString())) {
      throw new ValidationError('A file with identical content checksum already exists in this memory (duplicate prevented)');
    }

    // Run processing pipeline (enforces <= 1 MB image / <= 5 MB video and stores binaries in Appwrite Storage)
    const processed = await mediaProcessingService.processUpload(file, familyId, memoryId);

    // Persist only metadata and Appwrite file IDs in MongoDB; roll back Appwrite file if DB write fails
    let media: any;
    const isVideo = processed.mimeType.startsWith('video/');
    const isAudio = processed.mimeType.startsWith('audio/');
    const currentCoverId = memory.coverMediaId
      ? ((memory.coverMediaId as any)._id || memory.coverMediaId).toString()
      : null;
    const replacingCover = Boolean(
      options?.replaceExisting ||
      !currentCoverId ||
      (currentCoverId && supersededIds.has(currentCoverId))
    );

    try {
      media = await mediaRepository.create({
        familyId: new Types.ObjectId(familyId),
        memoryId: new Types.ObjectId(memoryId),
        mediaCategory: 'MEMORY',
        storageProvider: processed.storageProvider,
        appwriteFileId: processed.appwriteFileId,
        appwriteThumbnailFileId: processed.appwriteThumbnailFileId,
        appwriteBucketId: processed.appwriteBucketId,
        uploadedBy: new Types.ObjectId(actorUserId),
        originalFileName: processed.originalFileName,
        storageKey: processed.storageKey,
        mimeType: processed.mimeType,
        fileSize: processed.fileSize,
        sha256Checksum: processed.sha256Checksum,
        width: processed.width,
        height: processed.height,
        duration: processed.duration,
        thumbnailStorageKey: processed.thumbnailStorageKey,
        processingStatus: processed.processingStatus,
        visibility: memory.visibility,
      });

      const memoryUpdate: Record<string, any> = {};
      if (replacingCover || isVideo || isAudio) {
        memoryUpdate.coverMediaId = media._id;
      }
      if (isVideo && memory.memoryType !== MemoryType.VIDEO) {
        memoryUpdate.memoryType = MemoryType.VIDEO;
      } else if (isAudio && memory.memoryType !== MemoryType.AUDIO) {
        memoryUpdate.memoryType = MemoryType.AUDIO;
      } else if (
        options?.replaceExisting &&
        !isVideo &&
        !isAudio &&
        processed.mimeType.startsWith('image/') &&
        memory.memoryType !== MemoryType.PHOTO
      ) {
        memoryUpdate.memoryType = MemoryType.PHOTO;
      }

      if (Object.keys(memoryUpdate).length > 0) {
        await memoryRepository.update(memoryId, memoryUpdate);
      }
    } catch (dbErr) {
      if (media?._id) {
        await mediaRepository.delete(media._id).catch(() => {});
      }
      await this.rollbackUploadedKeys(
        this.getAppwriteKeysForCleanup(processed),
        'uploadMedia:dbFailure'
      );
      throw dbErr;
    }

    // Only after the new media & memory updates are safely saved, delete superseded Appwrite files & DB rows
    if (supersededMedia.length > 0) {
      const storageService = getMediaStorageService();
      for (const oldMedia of supersededMedia) {
        const oldId = oldMedia._id.toString();
        const keys = this.getAppwriteKeysForCleanup(oldMedia);
        for (const key of keys) {
          try {
            await storageService.deleteFile(key);
          } catch (cleanupErr) {
            logger.warn({ mediaId: oldId, key, cleanupErr }, 'Superseded Appwrite media cleanup failed');
          }
        }
        await mediaRepository.delete(oldId).catch(() => {});
        await auditService.log(
          familyId,
          actorUserId,
          AuditAction.MEDIA_DELETED,
          'Media',
          oldId,
          {
            originalFileName: oldMedia.originalFileName,
            appwriteFileId: oldMedia.appwriteFileId,
            reason: 'REPLACED',
            replacedByMediaId: media._id.toString(),
          }
        );
      }
    }

    // Audit log
    await auditService.log(
      familyId,
      actorUserId,
      AuditAction.MEDIA_UPLOADED,
      'Media',
      media._id.toString(),
      {
        originalFileName: media.originalFileName,
        fileSize: media.fileSize,
        mimeType: media.mimeType,
        storageProvider: media.storageProvider,
        appwriteFileId: media.appwriteFileId,
        sha256Checksum: media.sha256Checksum,
      }
    );

    const urls = this.buildMediaUrls(media);
    return {
      ...media.toObject(),
      id: media._id.toString(),
      ...urls,
    };
  }

  private async isActorAuthorizedForMedia(actorUserId: string, media: any): Promise<boolean> {
    const familyId = media.familyId?.toString();
    if (!familyId) return false;

    const isSuper = await isUserSuperAdmin(actorUserId);
    if (isSuper) return true;

    const memory = media.memoryId ? await memoryRepository.findById(media.memoryId) : null;
    if (memory) {
      const auth = await authorizationService.canViewMemory(actorUserId, familyId, memory);
      return auth.allowed;
    }

    const membership = await membershipRepository.findByUserAndFamily(actorUserId, familyId);
    if (!membership || membership.status !== 'ACTIVE') {
      return false;
    }

    // Enforce PRIVATE media visibility for profile photos & standalone media
    if (media.visibility === MemoryVisibility.PRIVATE) {
      const uploadedById =
        typeof media.uploadedBy === 'object' && media.uploadedBy !== null
          ? media.uploadedBy._id?.toString() || media.uploadedBy.id?.toString()
          : media.uploadedBy?.toString();
      if (uploadedById === actorUserId || isAdminRole(membership.role)) {
        return true;
      }
      if (media.memberId) {
        const member = await memberRepository.findById(media.memberId);
        if (member?.linkedUserId?.toString() === actorUserId) {
          return true;
        }
      }
      return false;
    }

    // Also honor member-level privacySettings.visibility === 'PRIVATE'
    if (media.mediaCategory === 'PROFILE_PHOTO' && media.memberId) {
      const member = await memberRepository.findById(media.memberId);
      if (member?.privacySettings?.visibility === 'PRIVATE') {
        const isSelfNode = member.linkedUserId?.toString() === actorUserId;
        const uploadedById =
          typeof media.uploadedBy === 'object' && media.uploadedBy !== null
            ? media.uploadedBy._id?.toString() || media.uploadedBy.id?.toString()
            : media.uploadedBy?.toString();
        return isSelfNode || uploadedById === actorUserId || isAdminRole(membership.role);
      }
    }

    return true;
  }

  async getMediaById(mediaId: string, actorUserId?: string) {
    if (!actorUserId) {
      throw new UnauthorizedError('Authentication required to access media metadata');
    }

    const media = await mediaRepository.findById(mediaId);
    if (!media) {
      throw new NotFoundError('Media file not found');
    }

    const allowed = await this.isActorAuthorizedForMedia(actorUserId, media);
    if (!allowed) {
      throw new ForbiddenError('Not authorized to access this media file');
    }

    const urls = this.buildMediaUrls(media);
    return {
      ...media.toObject(),
      id: media._id.toString(),
      ...urls,
    };
  }

  async getMediaAccess(mediaId: string, actorUserId: string) {
    if (!actorUserId) {
      throw new UnauthorizedError('Authentication required to access media');
    }

    const media = await mediaRepository.findById(mediaId);
    if (!media) {
      throw new NotFoundError('Media file not found');
    }

    const allowed = await this.isActorAuthorizedForMedia(actorUserId, media);
    if (!allowed) {
      throw new ForbiddenError('Not authorized to access this media file');
    }

    const urls = this.buildMediaUrls(media);

    await auditService.log(
      media.familyId.toString(),
      actorUserId,
      AuditAction.MEDIA_ACCESSED,
      'Media',
      mediaId,
      { fileName: media.originalFileName }
    );

    return {
      mediaId: media._id.toString(),
      originalFileName: media.originalFileName,
      mimeType: media.mimeType,
      fileSize: media.fileSize,
      storageProvider: media.storageProvider,
      appwriteFileId: media.appwriteFileId,
      ...urls,
      expiresInSeconds: 3600,
    };
  }

  async getMediaStream(
    mediaId: string,
    options: {
      token?: string;
      expires?: number;
      isThumbnail?: boolean;
      actorUserId?: string;
      range?: { start: number; end: number };
    }
  ) {
    const media = await mediaRepository.findById(mediaId);
    if (!media) {
      throw new NotFoundError('Media file not found');
    }

    const storageService = getMediaStorageService();

    // Strict Security Verification:
    // Requires EITHER a valid non-expired HMAC signed token OR an authenticated user with verified family/memory permission.
    let authorized = false;

    if (options.token && options.expires) {
      authorized = storageService.verifySignedUrl(
        mediaId,
        options.token,
        options.expires,
        !!options.isThumbnail
      );
    }

    if (!authorized && options.actorUserId) {
      authorized = await this.isActorAuthorizedForMedia(options.actorUserId, media);
      if (!authorized) {
        throw new ForbiddenError('Not authorized to access this media file');
      }
    }

    if (!authorized) {
      throw new UnauthorizedError('Authentication or a valid signed media access token is required');
    }

    // Video Thumbnail Handling
    if (options.isThumbnail && !media.thumbnailStorageKey && media.mimeType && media.mimeType.startsWith('video/')) {
      const cleanTitle = (media.originalFileName || 'Family Video')
        .replace(/\.[^/.]+$/, '')
        .replace(/[-_]/g, ' ')
        .substring(0, 26);
      const escapedTitle = cleanTitle
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
      const svgPoster = Buffer.from(`<svg width="480" height="270" viewBox="0 0 480 270" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="vgrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" style="stop-color:#0f172a;stop-opacity:1" />
            <stop offset="60%" style="stop-color:#1e1b4b;stop-opacity:1" />
            <stop offset="100%" style="stop-color:#312e81;stop-opacity:1" />
          </linearGradient>
        </defs>
        <rect width="480" height="270" fill="url(#vgrad)" />
        <circle cx="240" cy="120" r="36" fill="#2563eb" opacity="0.95" />
        <polygon points="232,104 256,120 232,136" fill="#ffffff" />
        <text x="240" y="190" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="bold" fill="#ffffff" text-anchor="middle">
          ${escapedTitle}
        </text>
        <text x="240" y="215" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600" fill="#93c5fd" text-anchor="middle">
          Family Video Keepsake
        </text>
      </svg>`);

      return {
        stream: Readable.from(svgPoster),
        contentLength: svgPoster.length,
        mimeType: 'image/svg+xml',
        fileName: `${cleanTitle}_poster.svg`,
      };
    }

    const useThumb = Boolean(options.isThumbnail && (media.appwriteThumbnailFileId || media.thumbnailStorageKey));
    const storageKey = useThumb
      ? (media.appwriteThumbnailFileId ? `appwrite:${media.appwriteThumbnailFileId}` : (media.thumbnailStorageKey as string))
      : (media.appwriteFileId ? `appwrite:${media.appwriteFileId}` : media.storageKey);

    const mimeType = useThumb ? 'image/webp' : (media.mimeType || 'application/octet-stream');

    // Handle legacy data: URIs directly as buffer streams (keeps existing Base64 media readable)
    if (storageKey.startsWith('data:')) {
      try {
        const commaIndex = storageKey.indexOf(',');
        const header = storageKey.substring(0, commaIndex);
        const mimeMatch = header.match(/data:([^;]+)/);
        const resolvedMime = mimeMatch ? mimeMatch[1] : mimeType;
        const base64Data = storageKey.substring(commaIndex + 1);
        const buffer = Buffer.from(base64Data, 'base64');
        const totalSize = buffer.length;

        if (options.range) {
          const start = options.range.start || 0;
          const end = options.range.end !== undefined && !isNaN(options.range.end) ? options.range.end : totalSize - 1;
          const chunk = buffer.subarray(start, end + 1);
          return {
            stream: Readable.from(chunk),
            mimeType: resolvedMime,
            fileName: media.originalFileName || 'media',
            totalSize,
            contentLength: chunk.length,
            contentRange: `bytes ${start}-${end}/${totalSize}`,
          };
        }

        return {
          stream: Readable.from(buffer),
          mimeType: resolvedMime,
          fileName: media.originalFileName || 'media',
          totalSize,
          contentLength: totalSize,
        };
      } catch (err) {
        console.error('Failed to parse base64 data URL for streaming:', err);
      }
    }

    // Legacy external HTTP(S) redirect support
    if (storageKey.startsWith('http://') || storageKey.startsWith('https://')) {
      return {
        redirectUrl: storageKey,
        mimeType,
        fileName: media.originalFileName,
        totalSize: media.fileSize || 0,
        contentLength: media.fileSize || 0,
      };
    }

    // Read-only compatibility for pre-migration local disk media records
    if (media.storageProvider === 'local' && !media.appwriteFileId && !storageKey.startsWith('appwrite:')) {
      const legacyLocal = getLegacyLocalStorageService();
      const localStream = await legacyLocal.getFileStream(storageKey, options.range);
      return {
        ...localStream,
        mimeType,
        fileName: media.originalFileName,
      };
    }

    try {
      const streamResult = await storageService.getFileStream(storageKey, options.range);
      return {
        ...streamResult,
        mimeType,
        fileName: media.originalFileName,
      };
    } catch (fsErr) {
      if (media.storageKey && (media.storageKey.startsWith('http://') || media.storageKey.startsWith('https://'))) {
        return {
          redirectUrl: media.storageKey,
          mimeType,
          fileName: media.originalFileName,
          totalSize: media.fileSize || 0,
          contentLength: media.fileSize || 0,
        };
      }
      throw fsErr;
    }
  }

  async deleteMedia(mediaId: string, actorUserId: string) {
    const media = await mediaRepository.findById(mediaId);
    if (!media) {
      throw new NotFoundError('Media file not found');
    }

    const familyId = media.familyId.toString();
    let memory: any = null;

    if (media.memoryId) {
      memory = await memoryRepository.findById(media.memoryId);
      if (!memory) {
        throw new NotFoundError('Associated memory not found');
      }

      const authResult = await authorizationService.canManageMemory(
        actorUserId,
        familyId,
        memory,
        Permission.DELETE_MEMORY
      );
      if (!authResult.allowed) {
        throw new ForbiddenError(authResult.reason || 'Insufficient permissions to delete media file');
      }
    } else {
      // Standalone media (e.g., PROFILE_PHOTO) authorization
      const isSuper = await isUserSuperAdmin(actorUserId);
      if (!isSuper) {
        const membership = await membershipRepository.findByUserAndFamily(actorUserId, familyId);
        if (!membership || membership.status !== 'ACTIVE') {
          throw new ForbiddenError('Not authorized to delete media in this family space');
        }
        const uploadedById =
          typeof media.uploadedBy === 'object' && media.uploadedBy !== null
            ? (media.uploadedBy as any)._id?.toString() || (media.uploadedBy as any).id?.toString()
            : media.uploadedBy?.toString();
        const isUploader = uploadedById === actorUserId;
        let isSelfMember = false;
        if (media.memberId) {
          const member = await memberRepository.findById(media.memberId);
          isSelfMember = Boolean(
            (member?.linkedUserId && member.linkedUserId.toString() === actorUserId) ||
            (membership.memberId && member && membership.memberId.toString() === member._id.toString())
          );
        }
        if (!isAdminRole(membership.role) && !isUploader && !isSelfMember) {
          throw new ForbiddenError('Insufficient permissions to delete this profile photo');
        }
      }
    }

    // Delete files from Appwrite Storage first so real storage failures keep the DB pointer intact for retry.
    // Already-missing Appwrite files (404 / storage_file_not_found) are handled idempotently inside AppwriteStorageService.
    // Do NOT delete legacy Base64 photos or pre-migration local files automatically.
    const storageService = getMediaStorageService();
    const keysToDelete = this.getAppwriteKeysForCleanup(media);
    for (const key of keysToDelete) {
      await storageService.deleteFile(key);
    }

    // Delete metadata record from MongoDB
    await mediaRepository.delete(mediaId);

    // If this media was a memory cover (handle populated or raw ObjectId), clear or pick another remaining asset
    const coverMediaIdStr = memory?.coverMediaId
      ? ((memory.coverMediaId as any)._id || memory.coverMediaId).toString()
      : null;
    if (memory && coverMediaIdStr === mediaId) {
      const remainingMedia = await mediaRepository.findByMemory(memory._id);
      const nextCover = remainingMedia[0]?._id || null;
      await memoryRepository.update(memory._id, { coverMediaId: nextCover });
    }

    // If this media was a member's active profile photo, clear the reference
    if (media.mediaCategory === 'PROFILE_PHOTO') {
      await FamilyMember.updateMany(
        { familyId: media.familyId, profilePhotoMediaId: media._id },
        {
          $set: {
            profilePhoto: '',
            profilePhotoFileId: '',
          },
          $unset: {
            profilePhotoMediaId: '',
            profilePhotoStorageProvider: '',
          },
        }
      );
    }

    await auditService.log(
      familyId,
      actorUserId,
      AuditAction.MEDIA_DELETED,
      'Media',
      mediaId,
      {
        originalFileName: media.originalFileName,
        appwriteFileId: media.appwriteFileId,
        storageProvider: media.storageProvider,
      }
    );

    return { success: true, message: 'Media successfully deleted' };
  }

  /**
   * Deletes all Appwrite-backed media files and MongoDB Media documents linked to a memory.
   * Caller must already have verified delete authorization for the target memory & family.
   * Already-missing Appwrite files (404) are handled idempotently; legacy Base64 photos are never touched.
   */
  async deleteAllMediaForMemory(
    memoryId: string,
    familyId: string,
    actorUserId: string
  ): Promise<{ deletedCount: number; deletedFileIds: string[] }> {
    const mediaDocs = await Media.find({
      familyId: new Types.ObjectId(familyId),
      memoryId: new Types.ObjectId(memoryId),
    }).exec();

    const storageService = getMediaStorageService();
    const deletedFileIds: string[] = [];
    let deletedCount = 0;

    for (const media of mediaDocs) {
      const keys = this.getAppwriteKeysForCleanup(media);
      for (const key of keys) {
        await storageService.deleteFile(key);
        if (key.startsWith('appwrite:')) {
          deletedFileIds.push(key.slice('appwrite:'.length));
        }
      }

      await mediaRepository.delete(media._id);
      deletedCount++;

      await auditService.log(
        familyId,
        actorUserId,
        AuditAction.MEDIA_DELETED,
        'Media',
        media._id.toString(),
        {
          originalFileName: media.originalFileName,
          appwriteFileId: media.appwriteFileId,
          storageProvider: media.storageProvider,
          reason: 'MEMORY_DELETED',
        }
      );
    }

    return { deletedCount, deletedFileIds };
  }

  async checkDuplicate(familyId: string, sha256Checksum: string) {
    if (!sha256Checksum || typeof sha256Checksum !== 'string') {
      return { isDuplicate: false };
    }

    const existingMedia = await mediaRepository.findByChecksum(familyId, sha256Checksum.trim());
    if (!existingMedia) {
      return { isDuplicate: false };
    }

    const memory = existingMedia.memoryId ? await memoryRepository.findById(existingMedia.memoryId) : null;
    return {
      isDuplicate: true,
      existingMedia: {
        id: existingMedia._id.toString(),
        originalFileName: existingMedia.originalFileName,
        mimeType: existingMedia.mimeType,
        fileSize: existingMedia.fileSize,
      },
      existingMemory: memory
        ? {
            id: memory._id.toString(),
            title: memory.title,
            memoryType: memory.memoryType,
            eventDate: memory.eventDate,
            eventDateApprox: memory.eventDateApprox,
            location: memory.location,
          }
        : null,
    };
  }
}

export const mediaService = new MediaService();

import { Types } from 'mongoose';
import { FamilyMember } from '../models/FamilyMember.ts';
import type { IFamilyMembership } from '../models/FamilyMembership.ts';
import { memoryRepository, MemoryFilterOptions } from '../repositories/memoryRepository.ts';
import { mediaRepository } from '../repositories/mediaRepository.ts';
import { memberRepository } from '../repositories/memberRepository.ts';
import { branchRepository } from '../repositories/branchRepository.ts';
import { membershipRepository } from '../repositories/membershipRepository.ts';
import { authorizationService } from './authorizationService.ts';
import { auditService } from './auditService.ts';
import { getMediaStorageService } from './storage/MediaStorageService.ts';
import {
  AuditAction,
  MemoryType,
  MemoryVisibility,
  MemoryStatus,
  Permission,
  Role,
  normalizeRole,
  DEFAULT_ROLE_PERMISSIONS,
} from '../constants/index.ts';
import {
  NotFoundError,
  ForbiddenError,
  ValidationError,
} from '../utils/errors.ts';

export interface CreateMemoryInput {
  title: string;
  description?: string;
  memoryType: MemoryType;
  eventDate?: string | Date;
  eventDateApprox?: string;
  location?: string;
  visibility?: MemoryVisibility;
  memberIds?: string[];
  branchIds?: string[];
  tags?: string[];
  coverMediaId?: string;
  addedByMemberId?: string;
  addedByMemberName?: string;
}

export interface UpdateMemoryInput {
  title?: string;
  description?: string;
  memoryType?: MemoryType;
  eventDate?: string | Date | null;
  eventDateApprox?: string;
  location?: string;
  visibility?: MemoryVisibility;
  memberIds?: string[];
  branchIds?: string[];
  tags?: string[];
  coverMediaId?: string | null;
  status?: MemoryStatus;
  addedByMemberId?: string;
  addedByMemberName?: string;
}

export class MemoryService {
  async createMemory(
    familyId: string,
    actorUserId: string,
    input: CreateMemoryInput
  ) {
    if (!input.title || !input.title.trim()) {
      throw new ValidationError('Memory title is required');
    }

    if (!input.memoryType || !Object.values(MemoryType).includes(input.memoryType)) {
      throw new ValidationError(`Invalid memory type: ${input.memoryType}`);
    }

    // RBAC check
    const authResult = await authorizationService.canCreateMemory(actorUserId, familyId);
    if (!authResult.allowed) {
      throw new ForbiddenError(authResult.reason || 'Insufficient permissions to create memory in this family');
    }

    // Validate member IDs belong to family
    const memberOids: Types.ObjectId[] = [];
    if (input.memberIds && input.memberIds.length > 0) {
      for (const mId of input.memberIds) {
        if (mId && Types.ObjectId.isValid(mId)) {
          const member = await memberRepository.findById(mId);
          if (member && member.familyId.toString() === familyId) {
            memberOids.push(new Types.ObjectId(mId));
          }
        }
      }
    }

    // Validate branch IDs belong to family
    const branchOids: Types.ObjectId[] = [];
    if (input.branchIds && input.branchIds.length > 0) {
      for (const bId of input.branchIds) {
        if (bId && Types.ObjectId.isValid(bId)) {
          const branch = await branchRepository.findById(bId);
          if (branch && branch.familyId.toString() === familyId) {
            branchOids.push(new Types.ObjectId(bId));
          }
        }
      }
    }

    // Clean tags
    const normalizedTags = (input.tags || [])
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0);

    const parsedDate = input.eventDate ? new Date(input.eventDate) : undefined;
    if (parsedDate) {
      if (isNaN(parsedDate.getTime())) {
        throw new ValidationError('Invalid memory event date.');
      }
      if (parsedDate.getTime() > Date.now()) {
        throw new ValidationError('Memory event date cannot be a future date.');
      }
    }

    // Resolve authoring member
    let authorMemberId: Types.ObjectId | undefined = undefined;
    let authorMemberName: string | undefined = input.addedByMemberName?.trim();

    if (input.addedByMemberId && Types.ObjectId.isValid(input.addedByMemberId)) {
      const authorMember = await memberRepository.findById(input.addedByMemberId);
      if (authorMember) {
        authorMemberId = new Types.ObjectId(input.addedByMemberId);
        if (!authorMemberName) {
          authorMemberName = authorMember.displayName || `${authorMember.firstName} ${authorMember.lastName}`.trim();
        }
      }
    }

    // If authorMemberId not yet resolved but author name is provided, match member by name in this family
    if (!authorMemberId && authorMemberName) {
      const cleanName = authorMemberName.trim();
      const matched = await FamilyMember.findOne({
        familyId: new Types.ObjectId(familyId),
        $or: [
          { displayName: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
          { firstName: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
          {
            $expr: {
              $regexMatch: {
                input: { $concat: ['$firstName', ' ', '$lastName'] },
                regex: `^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
                options: 'i',
              },
            },
          },
        ],
      }).exec();

      if (matched) {
        authorMemberId = matched._id;
        authorMemberName = matched.displayName || `${matched.firstName} ${matched.lastName}`.trim();
        if (!memberOids.some((oid) => oid.toString() === matched._id.toString())) {
          memberOids.push(matched._id);
        }
      }
    }

    if (!authorMemberId && memberOids.length > 0) {
      authorMemberId = memberOids[0];
      const m = await memberRepository.findById(memberOids[0].toString());
      if (m && !authorMemberName) {
        authorMemberName = m.displayName || `${m.firstName} ${m.lastName}`.trim();
      }
    }

    const memory = await memoryRepository.create({
      familyId: new Types.ObjectId(familyId),
      title: input.title.trim(),
      description: input.description?.trim() || '',
      memoryType: input.memoryType,
      createdBy: new Types.ObjectId(actorUserId),
      addedByMemberId: authorMemberId,
      addedByMemberName: authorMemberName,
      eventDate: parsedDate && !isNaN(parsedDate.getTime()) ? parsedDate : undefined,
      eventDateApprox: input.eventDateApprox?.trim(),
      location: input.location?.trim(),
      visibility: input.visibility || MemoryVisibility.FAMILY,
      memberIds: memberOids,
      branchIds: branchOids,
      tags: Array.from(new Set(normalizedTags)),
      status: MemoryStatus.ACTIVE,
    });

    // Audit logs
    await auditService.log(
      familyId,
      actorUserId,
      AuditAction.MEMORY_CREATED,
      'Memory',
      memory._id.toString(),
      {
        title: memory.title,
        memoryType: memory.memoryType,
        visibility: memory.visibility,
        memberCount: memberOids.length,
      }
    );

    if (memberOids.length > 0) {
      await auditService.log(
        familyId,
        actorUserId,
        AuditAction.MEMBER_TAGGED_IN_MEMORY,
        'Memory',
        memory._id.toString(),
        {
          taggedMemberIds: memberOids.map((id) => id.toString()),
        }
      );
    }

    // Send notification alerting all family members of new memory
    try {
      const { notificationService } = await import('./notificationService.ts');
      const authorLabel = authorMemberName || 'A family member';
      await notificationService.notifyFamily({
        familyId,
        type: 'MEMORY_ADDED',
        title: 'New Memory Shared',
        message: `${authorLabel} shared a new memory: "${memory.title}"`,
        entityType: 'Memory',
        entityId: memory._id.toString(),
        actorUserId: actorUserId,
        actorName: authorLabel,
      });
    } catch (notifErr) {
      console.warn('Could not dispatch memory notification:', notifErr);
    }

    return memory;
  }

  private async ensureActiveMembership(
    actorUserId: string,
    familyId: string
  ): Promise<IFamilyMembership | null> {
    let membership: IFamilyMembership | null = await membershipRepository.findByUserAndFamily(actorUserId, familyId);
    if (!membership || membership.status !== 'ACTIVE') {
      try {
        const { User } = await import('../models/User.ts');
        const user = await User.findById(actorUserId);
        if (user && Types.ObjectId.isValid(familyId)) {
          const { FamilyMembership } = await import('../models/FamilyMembership.ts');
          const isSuperOrAdmin = user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN;
          const assignedRole = isSuperOrAdmin ? Role.ADMIN : Role.VIEWER;
          membership = await FamilyMembership.findOneAndUpdate(
            { userId: user._id, familyId: new Types.ObjectId(familyId) },
            {
              $setOnInsert: {
                userId: user._id,
                familyId: new Types.ObjectId(familyId),
                role: assignedRole,
                status: 'ACTIVE',
                permissions: DEFAULT_ROLE_PERMISSIONS[assignedRole],
              },
            },
            { upsert: true, new: true }
          ).exec();
        }
      } catch {
        // Graceful fallback
      }
    }
    return membership;
  }

  async getMemories(
    familyId: string,
    actorUserId: string,
    filters: MemoryFilterOptions
  ) {
    const membership = await this.ensureActiveMembership(actorUserId, familyId);
    if (!membership || membership.status !== 'ACTIVE') {
      throw new ForbiddenError('Active membership required to browse family memories');
    }

    const isOwnerOrAdmin =
      normalizeRole(membership.role) === Role.ADMIN;

    let allowedBranchIds: string[] = [];
    if (!isOwnerOrAdmin && membership.memberId) {
      const member = await memberRepository.findById(membership.memberId);
      if (member && member.branchIds) {
        allowedBranchIds = member.branchIds.map((b) => b.toString());
      }
    }

    const result = await memoryRepository.findWithFilters(familyId, {
      ...filters,
      actorUserId,
      isOwnerOrAdmin,
      allowedBranchIds,
    });

    // Generate signed URLs for cover media
    const storageService = getMediaStorageService();
    const enrichedMemories = result.memories.map((m: any) => {
      if (m.coverMedia) {
        return {
          ...m,
          coverMediaUrl: storageService.generateSignedUrl(m.coverMedia._id.toString(), {
            isThumbnail: true,
          }),
        };
      }
      return m;
    });

    return {
      ...result,
      memories: enrichedMemories,
    };
  }

  async getMemoryById(familyId: string, memoryId: string, actorUserId: string) {
    const memory = await memoryRepository.findById(memoryId);
    if (!memory) {
      throw new NotFoundError('Memory not found');
    }

    if (memory.familyId.toString() !== familyId) {
      throw new ForbiddenError('Memory does not belong to this family space');
    }

    const authResult = await authorizationService.canViewMemory(actorUserId, familyId, memory);
    if (!authResult.allowed) {
      throw new ForbiddenError(authResult.reason || 'Not authorized to view this memory');
    }

    // Retrieve media items associated with this memory
    const mediaList = await mediaRepository.findByMemory(memoryId);
    const storageService = getMediaStorageService();

    const signedMedia = mediaList.map((media) => {
      const medId = media._id.toString();
      const signedStreamUrl = storageService.generateSignedUrl(medId, { isThumbnail: false });
      const signedThumbUrl = media.thumbnailStorageKey
        ? storageService.generateSignedUrl(medId, { isThumbnail: true })
        : signedStreamUrl;
      return {
        ...media,
        id: medId,
        streamUrl: signedStreamUrl,
        thumbnailUrl: signedThumbUrl,
        url: signedStreamUrl,
      };
    });

    const rawCoverId = memory.coverMediaId
      ? ((memory.coverMediaId as any)._id || memory.coverMediaId).toString()
      : null;
    const coverMedia =
      signedMedia.find((m) => m.id === rawCoverId) ||
      signedMedia[0] ||
      (rawCoverId
        ? {
            id: rawCoverId,
            _id: rawCoverId,
            streamUrl: storageService.generateSignedUrl(rawCoverId, { isThumbnail: false }),
            thumbnailUrl: storageService.generateSignedUrl(rawCoverId, { isThumbnail: true }),
            url: storageService.generateSignedUrl(rawCoverId, { isThumbnail: false }),
          }
        : null);

    return {
      ...memory.toObject(),
      coverMedia,
      coverMediaUrl: coverMedia?.thumbnailUrl || coverMedia?.streamUrl || null,
      media: signedMedia,
    };
  }

  async updateMemory(
    familyId: string,
    memoryId: string,
    actorUserId: string,
    input: UpdateMemoryInput
  ) {
    const memory = await memoryRepository.findById(memoryId);
    if (!memory) {
      throw new NotFoundError('Memory not found');
    }

    const authResult = await authorizationService.canManageMemory(
      actorUserId,
      familyId,
      memory,
      Permission.EDIT_MEMORY
    );
    if (!authResult.allowed) {
      throw new ForbiddenError(authResult.reason || 'Insufficient authority to edit this memory');
    }

    const updates: Partial<any> = {};

    if (input.title !== undefined) {
      if (!input.title.trim()) {
        throw new ValidationError('Title cannot be empty');
      }
      updates.title = input.title.trim();
    }

    if (input.description !== undefined) {
      updates.description = input.description.trim();
    }

    if (input.memoryType !== undefined) {
      if (!Object.values(MemoryType).includes(input.memoryType)) {
        throw new ValidationError(`Invalid memory type: ${input.memoryType}`);
      }
      updates.memoryType = input.memoryType;
    }

    if (input.eventDate !== undefined) {
      if (input.eventDate === null) {
        updates.eventDate = null;
      } else {
        const parsed = new Date(input.eventDate);
        if (isNaN(parsed.getTime())) {
          throw new ValidationError('Invalid memory event date.');
        }
        if (parsed.getTime() > Date.now()) {
          throw new ValidationError('Memory event date cannot be a future date.');
        }
        updates.eventDate = parsed;
      }
    }

    if (input.eventDateApprox !== undefined) {
      updates.eventDateApprox = input.eventDateApprox.trim();
    }

    if (input.location !== undefined) {
      updates.location = input.location.trim();
    }

    if (input.visibility !== undefined && input.visibility !== memory.visibility) {
      updates.visibility = input.visibility;
      await auditService.log(
        familyId,
        actorUserId,
        AuditAction.MEMORY_VISIBILITY_CHANGED,
        'Memory',
        memoryId,
        {
          previousVisibility: memory.visibility,
          newVisibility: input.visibility,
        }
      );
    }

    if (input.memberIds !== undefined) {
      const memberOids: Types.ObjectId[] = [];
      for (const mId of input.memberIds) {
        if (!Types.ObjectId.isValid(mId)) {
          throw new ValidationError(`Invalid member ID: ${mId}`);
        }
        const member = await memberRepository.findById(mId);
        if (!member || member.familyId.toString() !== familyId) {
          throw new ValidationError(`Tagged member ${mId} not found in this family`);
        }
        memberOids.push(new Types.ObjectId(mId));
      }
      updates.memberIds = memberOids;

      const previousMemberStrs = new Set((memory.memberIds || []).map((m) => m._id?.toString() || m.toString()));
      const newlyTagged = input.memberIds.filter((id) => !previousMemberStrs.has(id));
      if (newlyTagged.length > 0) {
        await auditService.log(
          familyId,
          actorUserId,
          AuditAction.MEMBER_TAGGED_IN_MEMORY,
          'Memory',
          memoryId,
          { newlyTagged }
        );
      }
    }

    if (input.branchIds !== undefined) {
      const branchOids: Types.ObjectId[] = [];
      for (const bId of input.branchIds) {
        if (!Types.ObjectId.isValid(bId)) {
          throw new ValidationError(`Invalid branch ID: ${bId}`);
        }
        branchOids.push(new Types.ObjectId(bId));
      }
      updates.branchIds = branchOids;
    }

    if (input.tags !== undefined) {
      updates.tags = Array.from(
        new Set(input.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))
      );
    }

    if (input.coverMediaId !== undefined) {
      updates.coverMediaId = input.coverMediaId ? new Types.ObjectId(input.coverMediaId) : null;
    }

    if (input.status !== undefined && input.status !== memory.status) {
      updates.status = input.status;
      if (input.status === MemoryStatus.ARCHIVED) {
        await auditService.log(
          familyId,
          actorUserId,
          AuditAction.MEMORY_ARCHIVED,
          'Memory',
          memoryId,
          { reason: 'Archived by user' }
        );
      }
    }

    const updated = await memoryRepository.update(memoryId, updates);

    await auditService.log(
      familyId,
      actorUserId,
      AuditAction.MEMORY_UPDATED,
      'Memory',
      memoryId,
      { updatedFields: Object.keys(updates) }
    );

    return updated;
  }

  async deleteMemory(familyId: string, memoryId: string, actorUserId: string) {
    const memory = await memoryRepository.findById(memoryId);
    if (!memory) {
      throw new NotFoundError('Memory not found');
    }

    const authResult = await authorizationService.canManageMemory(
      actorUserId,
      familyId,
      memory,
      Permission.DELETE_MEMORY
    );
    if (!authResult.allowed) {
      throw new ForbiddenError(authResult.reason || 'Insufficient permissions to delete this memory');
    }

    // Soft-delete / Archive memory
    await memoryRepository.archive(memoryId);

    await auditService.log(
      familyId,
      actorUserId,
      AuditAction.MEMORY_ARCHIVED,
      'Memory',
      memoryId,
      { title: memory.title }
    );

    return { success: true, message: 'Memory successfully archived' };
  }

  async getStats(familyId: string, actorUserId: string) {
    const membership = await this.ensureActiveMembership(actorUserId, familyId);
    if (!membership || membership.status !== 'ACTIVE') {
      throw new ForbiddenError('Active membership required to view memory stats');
    }

    return memoryRepository.getStats(familyId);
  }

  async getOnThisDay(familyId: string, actorUserId: string) {
    const membership = await this.ensureActiveMembership(actorUserId, familyId);
    if (!membership || membership.status !== 'ACTIVE') {
      throw new ForbiddenError('Active membership required to access historic memories');
    }

    const now = new Date();
    const month = now.getMonth() + 1; // 1-12
    const day = now.getDate(); // 1-31

    const isOwnerOrAdmin =
      normalizeRole(membership.role) === Role.ADMIN;
    const allowedBranchIds = membership.branchId ? [membership.branchId.toString()] : [];

    const memories = await memoryRepository.getOnThisDay(familyId, month, day, {
      actorUserId,
      isOwnerOrAdmin,
      allowedBranchIds,
    });
    const storageService = getMediaStorageService();

    return memories.map((m: any) => {
      if (m.coverMediaId && (m.coverMediaId._id || m.coverMediaId.id)) {
        const medId = (m.coverMediaId._id || m.coverMediaId.id).toString();
        const signedStreamUrl = storageService.generateSignedUrl(medId, { isThumbnail: false });
        const signedThumbUrl = m.coverMediaId.thumbnailStorageKey
          ? storageService.generateSignedUrl(medId, { isThumbnail: true })
          : signedStreamUrl;
        const signedCover = {
          ...m.coverMediaId,
          id: medId,
          streamUrl: signedStreamUrl,
          thumbnailUrl: signedThumbUrl,
          url: signedStreamUrl,
        };
        return {
          ...m,
          coverMediaId: signedCover,
          coverMedia: signedCover,
          coverMediaUrl: signedThumbUrl,
        };
      }
      return m;
    });
  }
}

export const memoryService = new MemoryService();

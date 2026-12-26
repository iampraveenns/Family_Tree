import { Types } from 'mongoose';
import { memberRepository, MemberQueryOptions } from '../repositories/memberRepository.ts';
import { membershipRepository } from '../repositories/membershipRepository.ts';
import { relationshipRepository } from '../repositories/relationshipRepository.ts';
import { branchRepository } from '../repositories/branchRepository.ts';
import { familyService } from './familyService.ts';
import { auditService } from './auditService.ts';
import { Branch } from '../models/Branch.ts';
import { FamilyMember, IFamilyMember } from '../models/FamilyMember.ts';
import { Memory } from '../models/Memory.ts';
import { FamilyEvent } from '../models/FamilyEvent.ts';
import { FamilyMembership } from '../models/FamilyMembership.ts';
import { FamilyInvitation } from '../models/FamilyInvitation.ts';
import { Media } from '../models/Media.ts';
import { userRepository } from '../repositories/userRepository.ts';
import { NotFoundError, ValidationError, ForbiddenError } from '../utils/errors.ts';
import { AuditAction, ErrorCode, Role, DEFAULT_ROLE_PERMISSIONS, BranchVisibility, normalizeRole } from '../constants/index.ts';
import { ServiceContext } from './familyService.ts';

import { formatStandardBranchName } from './branchService.ts';

function calculateAgeYears(dobStr?: string | null, atDateStr?: string | null): number {
  if (!dobStr) return 0;
  const rawDob = dobStr.trim();
  const birth = new Date(rawDob.includes('T') ? rawDob.split('T')[0] : rawDob);
  const target = atDateStr ? new Date(atDateStr.includes('T') ? atDateStr.split('T')[0] : atDateStr) : new Date();
  if (isNaN(birth.getTime()) || isNaN(target.getTime())) return 0;
  let age = target.getFullYear() - birth.getFullYear();
  const m = target.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && target.getDate() < birth.getDate())) {
    age--;
  }
  return age;
}

export class MemberService {
  private async resolveAndValidateBranchIds(
    familyId: string,
    branchIds: (string | Types.ObjectId)[],
    fallbackRootMemberId?: Types.ObjectId | string,
    context?: ServiceContext
  ): Promise<Types.ObjectId[]> {
    const resolvedOids: Types.ObjectId[] = [];
    const seen = new Set<string>();

    for (const bId of branchIds) {
      if (!bId) continue;
      const bIdStr = bId.toString().trim();
      if (!bIdStr) continue;

      // 1. If it's a valid 24-character ObjectId
      if (Types.ObjectId.isValid(bIdStr)) {
        const branch = await branchRepository.findByFamilyAndId(familyId, bIdStr);
        if (!branch) {
          throw new ValidationError(`Branch ${bIdStr} does not belong to family ${familyId}`);
        }
        const oidStr = branch._id.toString();
        if (!seen.has(oidStr)) {
          seen.add(oidStr);
          resolvedOids.push(branch._id);
        }
        continue;
      }

      // 2. If it's a slug or branch name (e.g. 'branch-aaa-a-branch' or 'Aaa A Branch')
      const cleanName = bIdStr.replace(/^branch-/, '').replace(/[-_]/g, ' ').trim();
      if (!cleanName) continue;
      const standardName = formatStandardBranchName(cleanName);

      try {
        let branch = await branchRepository.findByName(familyId, standardName);
        if (!branch) {
          branch = await branchRepository.findByName(familyId, cleanName);
        }
        if (!branch) {
          branch = await Branch.findOne({
            familyId: new Types.ObjectId(familyId),
            $or: [
              { name: { $regex: new RegExp(`^${standardName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
              { name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
              { name: { $regex: new RegExp(`^${bIdStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
            ],
          }).exec();
        }

        if (branch) {
          const oidStr = branch._id.toString();
          if (!seen.has(oidStr)) {
            seen.add(oidStr);
            resolvedOids.push(branch._id);
          }
          continue;
        }

        // 3. Dynamic lineage branch slug (e.g. 'branch-arun-branch')
        // Auto-create or resolve the branch safely without throwing duplicate key errors
        let rootMemId = fallbackRootMemberId;
        if (!rootMemId || !Types.ObjectId.isValid(rootMemId.toString())) {
          const firstMem = await FamilyMember.findOne({ familyId: new Types.ObjectId(familyId) }).exec();
          if (firstMem) rootMemId = firstMem._id;
        }

        if (rootMemId && Types.ObjectId.isValid(rootMemId.toString())) {
          try {
            const newBranch = await branchRepository.create({
              familyId: new Types.ObjectId(familyId),
              name: standardName || 'Family Branch',
              description: `${standardName || 'Lineage'} Branch of family`,
              rootMemberId: new Types.ObjectId(rootMemId.toString()),
              createdBy: context?.userId || 'system',
              visibility: BranchVisibility.FAMILY,
            });
            const oidStr = newBranch._id.toString();
            if (!seen.has(oidStr)) {
              seen.add(oidStr);
              resolvedOids.push(newBranch._id);
            }
          } catch {
            const existing = await Branch.findOne({
              familyId: new Types.ObjectId(familyId),
              name: standardName,
            }).exec();
            if (existing) {
              const oidStr = existing._id.toString();
              if (!seen.has(oidStr)) {
                seen.add(oidStr);
                resolvedOids.push(existing._id);
              }
            }
          }
          continue;
        }
      } catch (err) {
        console.warn('Graceful branch resolution warning:', err);
      }
    }

    return resolvedOids;
  }

  async createMember(familyId: string, data: Partial<IFamilyMember>, context?: ServiceContext): Promise<IFamilyMember> {
    // 1. Validate family exists
    await familyService.getFamilyById(familyId, context);

    // Mandatory fields check: First Name, Last Name, and Date of Birth
    if (!data.firstName?.trim() || !data.lastName?.trim() || !data.dateOfBirth?.trim()) {
      throw new ValidationError('First Name, Last Name, and Date of Birth are strictly mandatory.');
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const cleanDob = data.dateOfBirth.trim();
    if (cleanDob > todayStr) {
      throw new ValidationError('Date of Birth cannot be a future date.');
    }

    if (data.isLiving === false && (!data.dateOfDeath || !data.dateOfDeath.trim())) {
      throw new ValidationError('Date of Death (DOD) is mandatory for a deceased person.');
    }

    if (data.dateOfDeath && data.dateOfDeath.trim()) {
      const cleanDod = data.dateOfDeath.trim();
      if (cleanDod > todayStr) {
        throw new ValidationError('Date of Death cannot be a future date.');
      }
      if (cleanDod < cleanDob) {
        throw new ValidationError('Date of Death cannot be earlier than Date of Birth.');
      }
    }

    const rawDom = (data as any).dateOfMarriage || (data as any).marriageDate;
    if (rawDom && typeof rawDom === 'string' && rawDom.trim()) {
      const cleanDom = rawDom.trim();
      if (cleanDom > todayStr) {
        throw new ValidationError('Marriage date cannot be a future date.');
      }
      if (cleanDom < cleanDob) {
        throw new ValidationError('Marriage date cannot be earlier than Date of Birth.');
      }
      const marriageAge = calculateAgeYears(cleanDob, cleanDom);
      if (marriageAge <= 18) {
        throw new ValidationError('A person can only get married if their calculated age is greater than 18 years.');
      }
    }

    if (data.location !== undefined && typeof data.location === 'string') {
      data.location = data.location.trim();
    }
    if (data.birthPlace !== undefined && typeof data.birthPlace === 'string') {
      data.birthPlace = data.birthPlace.trim();
    }
    if (data.houseName !== undefined && typeof data.houseName === 'string') {
      data.houseName = data.houseName.trim();
    }
    if (data.profilePhoto !== undefined) {
      data.profilePhoto = typeof data.profilePhoto === 'string' && data.profilePhoto.trim().length > 0
        ? data.profilePhoto.trim()
        : '';
    }

    let linkedProfileMediaId: Types.ObjectId | null = null;
    if ((data as any).profilePhotoMediaId) {
      const rawMediaId = String((data as any).profilePhotoMediaId).trim();
      if (!Types.ObjectId.isValid(rawMediaId)) {
        throw new ValidationError('Invalid profilePhotoMediaId format');
      }
      const mediaDoc = await Media.findById(rawMediaId);
      if (!mediaDoc) {
        throw new ValidationError('Referenced profile photo media record does not exist');
      }
      if (mediaDoc.familyId.toString() !== familyId) {
        throw new ForbiddenError('Cannot attach a profile photo belonging to another family');
      }
      linkedProfileMediaId = mediaDoc._id;
      data.profilePhotoMediaId = mediaDoc._id;
      data.profilePhotoFileId = mediaDoc.appwriteFileId || (data as any).profilePhotoFileId || '';
      const mappedProvider =
        mediaDoc.storageProvider === 'appwrite' ||
        mediaDoc.storageProvider === 'local' ||
        mediaDoc.storageProvider === 'external'
          ? mediaDoc.storageProvider
          : 'appwrite';
      data.profilePhotoStorageProvider = mappedProvider;
      if (!data.profilePhoto) {
        data.profilePhoto = `/api/media/${mediaDoc._id.toString()}/view`;
      }
    } else if (data.profilePhoto && data.profilePhoto.startsWith('data:image/')) {
      data.profilePhotoStorageProvider = 'base64';
    } else if (data.profilePhoto && /^https?:\/\//i.test(data.profilePhoto)) {
      data.profilePhotoStorageProvider = 'external';
    }

    // 2. Validate and resolve branch references if provided
    if (data.branchIds && data.branchIds.length > 0) {
      data.branchIds = (await this.resolveAndValidateBranchIds(familyId, data.branchIds, undefined, context)) as any;
    }

    // 3. Optional Account Linking (completely optional - nodes do NOT require a registered account or email)
    const rawAccountEmail = (data as any).registeredEmail || (data as any).email || (data as any).userEmail || (data as any).accountEmail;
    const accountEmail = typeof rawAccountEmail === 'string' && rawAccountEmail.trim().length > 0
      ? rawAccountEmail.trim().toLowerCase()
      : undefined;
    const accountUserId = (data as any).linkedUserId || (data as any).userId;

    let linkedUser: any = null;
    if (accountEmail) {
      linkedUser = await userRepository.findByEmail(accountEmail);
      if (linkedUser) {
        data.linkedUserId = linkedUser._id;
        data.registeredEmail = linkedUser.email;
      } else {
        data.registeredEmail = accountEmail;
      }
    } else if (accountUserId && Types.ObjectId.isValid(accountUserId)) {
      linkedUser = await userRepository.findById(accountUserId);
      if (linkedUser) {
        data.linkedUserId = linkedUser._id;
        data.registeredEmail = linkedUser.email;
      }
    }

    // 4. Normalize display name
    const firstName = data.firstName?.trim() || '';
    const lastName = data.lastName?.trim() || '';
    const displayName = data.displayName?.trim() || `${firstName} ${lastName}`.trim();

    const member = await memberRepository.create({
      ...data,
      familyId: new Types.ObjectId(familyId),
      displayName,
      createdBy: context?.userId || 'system',
    });

    if (linkedProfileMediaId) {
      await Media.findByIdAndUpdate(linkedProfileMediaId, { $set: { memberId: member._id } });
    }

    // 5. Ensure the linked registered user is recorded in family memberships and linked directly
    if (data.linkedUserId) {
      try {
        const existingMembership = await membershipRepository.findByUserAndFamily(data.linkedUserId, familyId);
        if (!existingMembership) {
          await membershipRepository.create({
            userId: new Types.ObjectId(data.linkedUserId),
            familyId: new Types.ObjectId(familyId),
            memberId: member._id,
            role: Role.VIEWER,
            status: 'ACTIVE',
            permissions: DEFAULT_ROLE_PERMISSIONS[Role.VIEWER],
          });
        } else {
          existingMembership.memberId = member._id;
          await existingMembership.save();
        }
      } catch (err) {
        // Membership association log if needed
      }
    }

    // 6. Send notification to family members when a new person is added
    try {
      const { notificationService } = await import('./notificationService.ts');
      await notificationService.notifyFamily({
        familyId,
        type: 'MEMBER_ADDED',
        title: 'New Relative Added',
        message: `${member.firstName} ${member.lastName} was added to the family tree`,
        entityType: 'Member',
        entityId: member._id.toString(),
        actorUserId: context?.userId,
        actorName: context?.userName || 'A family member',
      });
    } catch (notifErr) {
      console.warn('Could not dispatch member notification:', notifErr);
    }

    const createAuditMeta: Record<string, unknown> = {
      displayName: member.displayName,
    };
    if (typeof data.profilePhoto === 'string' && data.profilePhoto.trim().length > 0) {
      createAuditMeta.profilePhotoUpdated = true;
    }

    await auditService.log(
      familyId,
      context?.userId || 'system',
      AuditAction.MEMBER_CREATED,
      'FamilyMember',
      member._id.toString(),
      createAuditMeta
    );

    // Real-time automatic branch synchronization
    try {
      const { branchService } = await import('./branchService.ts');
      await branchService.syncAutomaticBranches(familyId, context);
    } catch (syncErr) {
      console.warn('Real-time branch sync note during member creation:', syncErr);
    }

    return member;
  }

  async getMembers(
    familyId: string,
    options: MemberQueryOptions = {},
    context?: ServiceContext
  ): Promise<{ members: IFamilyMember[]; total: number; page: number; limit: number }> {
    await familyService.getFamilyById(familyId, context);
    return memberRepository.findByFamilyId(familyId, options);
  }

  async getMemberById(familyId: string, memberId: string, context?: ServiceContext): Promise<IFamilyMember> {
    await familyService.getFamilyById(familyId, context);

    if (!Types.ObjectId.isValid(memberId)) {
      throw new NotFoundError(`Family member '${memberId}' not found`, ErrorCode.MEMBER_NOT_FOUND);
    }

    const targetFamily = await familyService.getFamilyById(familyId, context);
    const resolvedFamilyId = targetFamily._id.toString();

    let member: IFamilyMember | null = null;
    if (Types.ObjectId.isValid(memberId)) {
      member = await memberRepository.findByFamilyAndId(resolvedFamilyId, memberId);
      if (!member && familyId !== resolvedFamilyId && Types.ObjectId.isValid(familyId)) {
        member = await memberRepository.findByFamilyAndId(familyId, memberId);
      }
      if (!member) {
        member = await memberRepository.findById(memberId);
      }
    }

    if (!member) {
      throw new NotFoundError(
        `Member with ID '${memberId}' does not exist in family '${familyId}'`,
        ErrorCode.MEMBER_NOT_FOUND
      );
    }

    return member;
  }

  async updateMember(
    familyId: string,
    memberId: string,
    data: Partial<IFamilyMember>,
    context?: ServiceContext
  ): Promise<IFamilyMember> {
    const targetFamily = await familyService.getFamilyById(familyId, context);
    const resolvedFamilyId = targetFamily._id.toString();

    let existing: IFamilyMember | null = null;
    if (Types.ObjectId.isValid(memberId)) {
      existing = await memberRepository.findByFamilyAndId(resolvedFamilyId, memberId);
      if (!existing && familyId !== resolvedFamilyId && Types.ObjectId.isValid(familyId)) {
        existing = await memberRepository.findByFamilyAndId(familyId, memberId);
      }
      if (!existing) {
        existing = await memberRepository.findById(memberId);
      }
    }

    // Resilience against stale client IDs: if not found by ID, attempt lookup by matching name within this family
    if (!existing && data.firstName && data.lastName) {
      existing = await FamilyMember.findOne({
        familyId: new Types.ObjectId(resolvedFamilyId),
        firstName: { $regex: new RegExp(`^${data.firstName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        lastName: { $regex: new RegExp(`^${data.lastName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      }).exec();
      if (!existing && familyId !== resolvedFamilyId && Types.ObjectId.isValid(familyId)) {
        existing = await FamilyMember.findOne({
          familyId: new Types.ObjectId(familyId),
          firstName: { $regex: new RegExp(`^${data.firstName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
          lastName: { $regex: new RegExp(`^${data.lastName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        }).exec();
      }
      if (existing) {
        memberId = existing._id.toString();
      }
    }

    // Resilience against name edits: if not found, match by existing member in family by display name or first name
    if (!existing && (data.displayName || data.firstName)) {
      const nameToMatch = (data.displayName || data.firstName)!.trim();
      existing = await FamilyMember.findOne({
        familyId: new Types.ObjectId(resolvedFamilyId),
        $or: [
          { displayName: { $regex: new RegExp(nameToMatch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') } },
          { firstName: { $regex: new RegExp(nameToMatch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') } },
        ],
      }).exec();
      if (existing) {
        memberId = existing._id.toString();
      }
    }

    if (!existing) {
      throw new NotFoundError(
        `Member with ID '${memberId}' does not exist in family '${familyId}'`,
        ErrorCode.MEMBER_NOT_FOUND
      );
    }

    const effectiveFamilyId = existing.familyId ? existing.familyId.toString() : resolvedFamilyId;

    // Secure Self-Profile Editing (JWT / Account-to-Node Matching)
    if (context?.userId && Types.ObjectId.isValid(context.userId)) {
      const membership = await membershipRepository.findByUserAndFamily(context.userId, effectiveFamilyId);
      const isOwner = Boolean(targetFamily.createdBy && targetFamily.createdBy.toString() === context.userId);
      const isRoleAdmin = isOwner || (membership ? normalizeRole(membership.role) === Role.ADMIN : false);
      if (!isRoleAdmin) {
        const isSelfNode = Boolean(
          (existing.linkedUserId && existing.linkedUserId.toString() === context.userId) ||
          (membership?.memberId && membership.memberId.toString() === existing._id.toString())
        );
        if (!isSelfNode) {
          throw new ForbiddenError('You are only authorized to edit your own profile node in the family tree');
        }
        delete data.branchIds;
        delete data.linkedUserId;
        delete (data as any).registeredEmail;
        delete (data as any).generation;
      }
    }

    // Validate and resolve branch updates if provided
    if (data.branchIds && data.branchIds.length > 0) {
      data.branchIds = (await this.resolveAndValidateBranchIds(
        effectiveFamilyId,
        data.branchIds,
        existing._id,
        context
      )) as any;
    }

    // Mandatory fields non-empty check on update
    if (data.firstName !== undefined && !data.firstName.trim()) {
      throw new ValidationError('First Name cannot be empty.');
    }
    if (data.lastName !== undefined && !data.lastName.trim()) {
      throw new ValidationError('Last Name cannot be empty.');
    }
    if (data.dateOfBirth !== undefined && !data.dateOfBirth.trim()) {
      throw new ValidationError('Date of Birth cannot be empty.');
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const effectiveDob = (data.dateOfBirth ?? existing.dateOfBirth)?.trim();

    if (data.dateOfBirth !== undefined && data.dateOfBirth.trim() > todayStr) {
      throw new ValidationError('Date of Birth cannot be a future date.');
    }

    if (data.isLiving === false && !data.dateOfDeath && !existing.dateOfDeath) {
      throw new ValidationError('Date of Death (DOD) is mandatory when marking a member as deceased.');
    }

    if (data.dateOfDeath !== undefined && data.dateOfDeath && data.dateOfDeath.trim()) {
      const cleanDod = data.dateOfDeath.trim();
      if (cleanDod > todayStr) {
        throw new ValidationError('Date of Death cannot be a future date.');
      }
      if (effectiveDob && cleanDod < effectiveDob) {
        throw new ValidationError('Date of Death cannot be earlier than Date of Birth.');
      }
    }

    const rawDom = (data as any).dateOfMarriage || (data as any).marriageDate;
    if (rawDom && typeof rawDom === 'string' && rawDom.trim()) {
      const cleanDom = rawDom.trim();
      if (cleanDom > todayStr) {
        throw new ValidationError('Marriage date cannot be a future date.');
      }
      if (effectiveDob && cleanDom < effectiveDob) {
        throw new ValidationError('Marriage date cannot be earlier than Date of Birth.');
      }
      if (effectiveDob) {
        const marriageAge = calculateAgeYears(effectiveDob, cleanDom);
        if (marriageAge <= 18) {
          throw new ValidationError('A person can only get married if their calculated age is greater than 18 years.');
        }
      }
    }

    if (data.location !== undefined && typeof data.location === 'string') {
      data.location = data.location.trim();
    }
    if (data.birthPlace !== undefined && typeof data.birthPlace === 'string') {
      data.birthPlace = data.birthPlace.trim();
    }
    if (data.houseName !== undefined && typeof data.houseName === 'string') {
      data.houseName = data.houseName.trim();
    }
    if (data.profilePhoto !== undefined) {
      data.profilePhoto = typeof data.profilePhoto === 'string' && data.profilePhoto.trim().length > 0
        ? data.profilePhoto.trim()
        : '';
    }

    let updatedProfileMediaId: Types.ObjectId | null = null;
    if ((data as any).profilePhotoMediaId) {
      const rawMediaId = String((data as any).profilePhotoMediaId).trim();
      if (!Types.ObjectId.isValid(rawMediaId)) {
        throw new ValidationError('Invalid profilePhotoMediaId format');
      }
      const mediaDoc = await Media.findById(rawMediaId);
      if (!mediaDoc) {
        throw new ValidationError('Referenced profile photo media record does not exist');
      }
      if (mediaDoc.familyId.toString() !== effectiveFamilyId) {
        throw new ForbiddenError('Cannot attach a profile photo belonging to another family');
      }
      updatedProfileMediaId = mediaDoc._id;
      data.profilePhotoMediaId = mediaDoc._id;
      data.profilePhotoFileId = mediaDoc.appwriteFileId || (data as any).profilePhotoFileId || '';
      const mappedProvider =
        mediaDoc.storageProvider === 'appwrite' ||
        mediaDoc.storageProvider === 'local' ||
        mediaDoc.storageProvider === 'external'
          ? mediaDoc.storageProvider
          : 'appwrite';
      data.profilePhotoStorageProvider = mappedProvider;
      if (!data.profilePhoto) {
        data.profilePhoto = `/api/media/${mediaDoc._id.toString()}/view`;
      }
    } else if (data.profilePhoto && data.profilePhoto.startsWith('data:image/')) {
      data.profilePhotoStorageProvider = 'base64';
    } else if (data.profilePhoto && /^https?:\/\//i.test(data.profilePhoto)) {
      data.profilePhotoStorageProvider = 'external';
      data.profilePhotoMediaId = null;
      data.profilePhotoFileId = '';
    } else if (data.profilePhoto === '') {
      data.profilePhotoMediaId = null;
      data.profilePhotoFileId = '';
      data.profilePhotoStorageProvider = undefined;
    }

    // Recompute displayName if first or last name changed and displayName wasn't explicitly provided
    if ((data.firstName || data.lastName) && !data.displayName) {
      const fn = (data.firstName ?? existing.firstName).trim();
      const ln = (data.lastName ?? existing.lastName).trim();
      data.displayName = `${fn} ${ln}`.trim();
    }

    const updated = await memberRepository.update(memberId, data);
    if (!updated) {
      throw new NotFoundError('Member not found for update', ErrorCode.MEMBER_NOT_FOUND);
    }

    if (updatedProfileMediaId) {
      await Media.findByIdAndUpdate(updatedProfileMediaId, { $set: { memberId: updated._id } });
    }

    const { profilePhoto: submittedProfilePhoto, ...restAuditData } = data as Record<string, unknown>;
    const updateAuditMeta: Record<string, unknown> = { ...restAuditData };
    if (submittedProfilePhoto !== undefined) {
      const normalizedNewPhoto =
        typeof submittedProfilePhoto === 'string' ? submittedProfilePhoto.trim() : '';
      const normalizedPreviousPhoto =
        typeof existing.profilePhoto === 'string' ? existing.profilePhoto.trim() : '';
      if (normalizedNewPhoto !== normalizedPreviousPhoto) {
        updateAuditMeta.profilePhotoUpdated = true;
      }
    }

    await auditService.log(
      effectiveFamilyId,
      context?.userId || 'system',
      AuditAction.MEMBER_UPDATED,
      'FamilyMember',
      memberId,
      updateAuditMeta
    );

    return updated;
  }

  async deleteMember(familyId: string, memberId: string, context?: ServiceContext): Promise<boolean> {
    await this.getMemberById(familyId, memberId, context);

    const memberOid = new Types.ObjectId(memberId);
    const familyOid = new Types.ObjectId(familyId);

    // 1. Cascade delete any relationships referencing this member
    await relationshipRepository.deleteByMember(familyId, memberId);

    // 2. Cascade cleanup orphaned member references across memories & events
    await Promise.all([
      Memory.updateMany(
        { familyId: familyOid, memberIds: memberOid },
        { $pull: { memberIds: memberOid } }
      ),
      FamilyEvent.updateMany(
        { familyId: familyOid, memberIds: memberOid },
        { $pull: { memberIds: memberOid } }
      ),
      FamilyMembership.updateMany(
        { familyId: familyOid, memberId: memberOid },
        { $unset: { memberId: '' } }
      ),
      FamilyInvitation.updateMany(
        { familyId: familyOid, targetMemberId: memberOid },
        { $unset: { targetMemberId: '' } }
      ),
    ]);

    const deleted = await memberRepository.delete(memberId);

    await auditService.log(
      familyId,
      context?.userId || 'system',
      AuditAction.MEMBER_DELETED,
      'FamilyMember',
      memberId
    );

    return deleted;
  }
}

export const memberService = new MemberService();

import { Types } from 'mongoose';
import { userRepository } from '../repositories/userRepository.ts';
import { refreshTokenRepository } from '../repositories/refreshTokenRepository.ts';
import { membershipRepository } from '../repositories/membershipRepository.ts';
import { superAdminCredentialRepository } from '../repositories/superAdminCredentialRepository.ts';
import { customerTenantRepository } from '../repositories/customerTenantRepository.ts';
import { sequenceCounterRepository } from '../repositories/sequenceCounterRepository.ts';
import { auditService } from './auditService.ts';
import { SecurityUtils } from '../utils/security.ts';
import { runInTransaction } from '../utils/transaction.ts';
import {
  UnauthorizedError,
  ConflictError,
  ForbiddenError,
  ValidationError,
  NotFoundError,
} from '../utils/errors.ts';
import { AuditAction, UserStatus, ErrorCode, Role, DEFAULT_ROLE_PERMISSIONS } from '../constants/index.ts';
import { logger } from '../utils/logger.ts';

function asTrimmedString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

export class AuthService {
  /**
   * Registers a new user account with strong password hashing and initial session.
   */
  async register(data: { name: string; email: string; password: string; avatar?: string }) {
    const email = asTrimmedString(data.email).toLowerCase();
    const cleanName = asTrimmedString(data.name);

    if (!cleanName) {
      throw new ValidationError('Name is required');
    }

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ValidationError('A valid email address is required');
    }

    if (typeof data.password !== 'string' || data.password.length < 4) {
      throw new ValidationError('Password must be at least 4 characters long');
    }

    const existingUser = await userRepository.findByEmail(email);
    if (existingUser) {
      throw new ConflictError('An account with this email already exists', ErrorCode.DUPLICATE_ENTITY);
    }

    const passwordHash = await SecurityUtils.hashPassword(data.password);
    const user = await userRepository.create({
      email,
      passwordHash,
      displayName: cleanName,
      avatar: data.avatar || '',
      status: UserStatus.ACTIVE,
    });

    const accessToken = SecurityUtils.generateAccessToken(user);
    const { rawToken, tokenHash, expiresAt } = SecurityUtils.generateRefreshTokenBundle();

    await refreshTokenRepository.create({
      userId: user._id,
      tokenHash,
      expiresAt,
    });

    await auditService.log(
      undefined,
      user._id.toString(),
      AuditAction.USER_REGISTERED,
      'User',
      user._id.toString(),
      { email: user.email }
    );

    // Dynamic family vault and account-to-node linking
    try {
      const { Family } = await import('../models/Family.ts');
      const { FamilyMember } = await import('../models/FamilyMember.ts');
      const { FamilyMembership } = await import('../models/FamilyMembership.ts');

      let family = await Family.findOne({});
      if (!family) {
        family = await Family.create({
          name: `${cleanName}'s Family`,
          description: `Family tree established by ${cleanName}`,
          originPlace: '',
          motto: 'Roots in the Earth, Branches to the Sky',
          createdBy: user._id,
          settings: {
            defaultMemberVisibility: 'FAMILY',
            allowMemberInvitations: true,
            allowPublicProfiles: false,
            timezone: 'UTC',
            dateFormat: 'YYYY-MM-DD',
          },
        });

        const nameParts = cleanName.split(' ');
        const firstName = nameParts[0] || 'User';
        const lastName = nameParts.slice(1).join(' ') || '';

        const member = await FamilyMember.create({
          familyId: family._id,
          firstName,
          lastName,
          displayName: cleanName,
          gender: 'OTHER',
          isLiving: true,
          linkedUserId: user._id,
          generation: 1,
          createdBy: user._id,
        });

        await FamilyMembership.create({
          userId: user._id,
          familyId: family._id,
          memberId: member._id,
          role: Role.ADMIN,
          status: 'ACTIVE',
          permissions: DEFAULT_ROLE_PERMISSIONS[Role.ADMIN],
        });
      } else {
        const matchedMember = await FamilyMember.findOne({
          familyId: family._id,
          $or: [
            { linkedUserId: user._id },
            { registeredEmail: email },
            { email },
          ],
        });

        const memberId = matchedMember ? matchedMember._id : undefined;
        if (matchedMember && !matchedMember.linkedUserId) {
          matchedMember.linkedUserId = user._id;
          await matchedMember.save();
        }

        const existingMembership = await FamilyMembership.findOne({
          userId: user._id,
          familyId: family._id,
        });

        if (!existingMembership) {
          await FamilyMembership.create({
            userId: user._id,
            familyId: family._id,
            memberId,
            role: Role.VIEWER,
            status: 'ACTIVE',
            permissions: DEFAULT_ROLE_PERMISSIONS[Role.VIEWER],
          });
        }
      }
    } catch (linkErr) {
      logger.warn({ linkErr }, 'Dynamic family or node linking note during registration');
    }

    return {
      user: {
        id: user._id.toString(),
        email: user.email,
        displayName: user.displayName,
        avatar: user.avatar,
        status: user.status,
        createdAt: user.createdAt,
      },
      accessToken,
      refreshToken: rawToken,
    };
  }

  /**
   * Helper to issue session tokens and build authenticated response payload with role and familyTreeId
   */
  private async issueSessionResponse(
    user: any,
    role: Role,
    data: { ip?: string; userAgent?: string },
    familyTreeId?: string
  ) {
    if (user.status === UserStatus.SUSPENDED) {
      throw new ForbiddenError('This user account has been suspended. Please contact administrator.');
    }

    await userRepository.updateLastLogin(user._id);

    // Ensure user has their role and familyTreeId persisted
    if (user.role !== role || (familyTreeId && user.familyTreeId !== familyTreeId)) {
      user.role = role;
      if (familyTreeId) user.familyTreeId = familyTreeId;
      await user.save();
    }

    const accessToken = SecurityUtils.generateAccessToken(user);
    const { rawToken, tokenHash, expiresAt } = SecurityUtils.generateRefreshTokenBundle();

    if (Types.ObjectId.isValid(user._id)) {
      await refreshTokenRepository.create({
        userId: user._id,
        tokenHash,
        expiresAt,
      });
    }

    await auditService.log(
      undefined,
      user._id.toString(),
      AuditAction.USER_LOGIN,
      'User',
      user._id.toString(),
      { ip: data.ip, userAgent: data.userAgent, role }
    );

    const { FamilyMember } = await import('../models/FamilyMember.ts');
    const { FamilyMembership } = await import('../models/FamilyMembership.ts');

    let linkedMember = await FamilyMember.findOne({ linkedUserId: user._id });
    if (!linkedMember && user.email) {
      linkedMember = await FamilyMember.findOne({
        $or: [
          { registeredEmail: user.email.toLowerCase().trim() },
          { email: user.email.toLowerCase().trim() },
        ],
      });
      if (linkedMember) {
        linkedMember.linkedUserId = user._id;
        await linkedMember.save();
      }
    }

    if (linkedMember) {
      const mem = await FamilyMembership.findOne({ userId: user._id, familyId: linkedMember.familyId });
      if (mem && (!mem.memberId || mem.memberId.toString() !== linkedMember._id.toString())) {
        mem.memberId = linkedMember._id;
        await mem.save();
      }
    }

    // Ensure active membership exists in MongoDB for targetFamilyId
    const targetFamilyId = familyTreeId || user.familyTreeId;
    if (targetFamilyId && Types.ObjectId.isValid(targetFamilyId)) {
      const famOid = new Types.ObjectId(targetFamilyId);
      const effectiveRole = role === Role.SUPER_ADMIN || role === Role.ADMIN ? Role.ADMIN : Role.VIEWER;
      await FamilyMembership.findOneAndUpdate(
        { userId: user._id, familyId: famOid },
        {
          $setOnInsert: {
            userId: user._id,
            familyId: famOid,
            role: effectiveRole,
            status: 'ACTIVE',
            permissions: DEFAULT_ROLE_PERMISSIONS[effectiveRole],
            memberId: linkedMember ? linkedMember._id : undefined,
          },
        },
        { upsert: true }
      );
    }

    const memberships = await membershipRepository.findByUser(user._id);

    return {
      user: {
        id: user._id.toString(),
        email: user.email,
        displayName: user.displayName,
        avatar: user.avatar,
        status: user.status,
        role,
        familyTreeId:
          familyTreeId ||
          user.familyTreeId ||
          (memberships[0]?.familyId as any)?._id?.toString() ||
          (memberships[0]?.familyId as any)?.toString(),
        lastLoginAt: user.lastLoginAt,
        memberId: linkedMember ? linkedMember._id.toString() : undefined,
        linkedMemberId: linkedMember ? linkedMember._id.toString() : undefined,
      },
      member: linkedMember ? linkedMember.toObject() : undefined,
      memberships,
      accessToken,
      refreshToken: rawToken,
    };
  }

  /**
   * Three-Tier Authentication backed entirely by MongoDB (Mongoose):
   * 1. Super Admin (Master Account in SuperAdminCredential)
   * 2. Admin (Customer Account in CustomerTenant)
   * 3. Viewer (Single Shared Account per Family Tree in CustomerTenant)
   */
  async login(data: { email: string; password: string; ip?: string; userAgent?: string }) {
    const identifier = asTrimmedString(data.email).toLowerCase();
    const cleanLoginPass = asTrimmedString(data.password);

    if (!identifier || !cleanLoginPass) {
      throw new UnauthorizedError('Invalid login code or password. Please verify your credentials and try again.');
    }

    // 1. Master Admin (Single Master Account stored in MongoDB SuperAdminCredential)
    const superCreds = await superAdminCredentialRepository.getCredentials();
    const activeSuperEmail = (
      superCreds?.email ||
      process.env.MASTER_ADMIN_EMAIL ||
      'familyroots@masterlogin.com'
    )
      .toLowerCase()
      .trim();

    const isSuperAdminIdentifier = identifier === activeSuperEmail;

    if (isSuperAdminIdentifier) {
      const { User } = await import('../models/User.ts');
      let superUser =
        (await userRepository.findByEmail(activeSuperEmail)) ||
        (await User.findOne({ role: Role.SUPER_ADMIN }));

      let isSuperPassValid = false;
      if (superCreds?.passwordHash) {
        isSuperPassValid = await SecurityUtils.comparePassword(cleanLoginPass, superCreds.passwordHash);
      }

      if (isSuperPassValid) {
        if (!superUser) {
          try {
            const passHash =
              superCreds?.passwordHash ||
              (await SecurityUtils.hashPassword(SecurityUtils.generateSecureRandomString(24)));
            superUser = await User.create({
              email: activeSuperEmail,
              passwordHash: passHash,
              displayName: 'Platform Master Admin',
              role: Role.SUPER_ADMIN,
              status: UserStatus.ACTIVE,
            });
          } catch {
            superUser = await User.findOne({ role: Role.SUPER_ADMIN });
          }
        }
        if (superUser) {
          return this.issueSessionResponse(superUser, Role.SUPER_ADMIN, data);
        }
      }

      await auditService.log(
        undefined,
        'unauthenticated',
        AuditAction.SECURITY_VIOLATION,
        'User',
        identifier,
        {
          attempt: 'MASTER_ADMIN_LOGIN_FAILURE',
          email: identifier,
          reason: 'Incorrect Master Admin password',
          ip: data.ip,
          userAgent: data.userAgent,
        }
      );

      throw new UnauthorizedError('Invalid Master Admin email or password. Please verify your credentials and try again.');
    }

    // 2. Admin (Customer Account stored in MongoDB CustomerTenant)
    const tenant = await customerTenantRepository.findByAdminCodeOrEmail(identifier);
    if (tenant) {
      let isPassValid = false;
      if (tenant.adminPasswordHash) {
        isPassValid = await SecurityUtils.comparePassword(cleanLoginPass, tenant.adminPasswordHash);
      }
      if (isPassValid) {
        const tenantFamilyId = tenant.familyTreeId.toString();
        let adminUser = await userRepository.findByEmail(tenant.adminEmail);
        if (!adminUser) {
          adminUser = await userRepository.create({
            email: tenant.adminEmail,
            passwordHash: tenant.adminPasswordHash,
            displayName: tenant.customerName,
            role: Role.ADMIN,
            familyTreeId: tenantFamilyId,
            status: UserStatus.ACTIVE,
          });
        }
        if (adminUser.status === UserStatus.SUSPENDED) {
          throw new UnauthorizedError('This account has been deactivated. Please contact Master Admin.');
        }
        return this.issueSessionResponse(adminUser, Role.ADMIN, data, tenantFamilyId);
      }

      await auditService.log(
        undefined,
        'unauthenticated',
        AuditAction.SECURITY_VIOLATION,
        'User',
        identifier,
        {
          attempt: 'ADMIN_LOGIN_FAILURE',
          email: identifier,
          reason: 'Incorrect Admin password',
          ip: data.ip,
          userAgent: data.userAgent,
        }
      );

      throw new UnauthorizedError('Invalid login code or password. Please verify your credentials and try again.');
    }

    // 3. Viewer (Single Shared Account per Family Tree in MongoDB CustomerTenant)
    const viewerTenant = await customerTenantRepository.findByViewerCode(identifier);

    if (
      viewerTenant ||
      identifier === 'viewer@familyroots.heritage' ||
      identifier === 'viewer'
    ) {
      let isViewerPassValid = false;

      if (viewerTenant?.viewerPasswordHash) {
        isViewerPassValid = await SecurityUtils.comparePassword(
          cleanLoginPass,
          viewerTenant.viewerPasswordHash
        );
      } else if (!viewerTenant) {
        const existingViewer = await userRepository.findByEmail('viewer@familyroots.heritage');
        if (existingViewer && existingViewer.status === UserStatus.ACTIVE && existingViewer.passwordHash) {
          isViewerPassValid = await SecurityUtils.comparePassword(cleanLoginPass, existingViewer.passwordHash);
        }
      }

      if (isViewerPassValid) {
        const targetFamilyId = viewerTenant?.familyTreeId?.toString();
        const viewerEmail = viewerTenant
          ? `${viewerTenant.viewerLoginCode.toLowerCase()}@familyroots.heritage`
          : 'viewer@familyroots.heritage';
        let viewerUser = await userRepository.findByEmail(viewerEmail);

        if (!viewerUser && viewerTenant) {
          const passHash =
            viewerTenant.viewerPasswordHash || (await SecurityUtils.hashPassword(cleanLoginPass));
          viewerUser = await userRepository.create({
            email: viewerEmail,
            passwordHash: passHash,
            displayName: `${viewerTenant.familyTreeName} Viewer`,
            role: Role.VIEWER,
            familyTreeId: targetFamilyId,
            status: UserStatus.ACTIVE,
          });
        }

        if (!viewerUser && !viewerTenant) {
          viewerUser = await userRepository.findByEmail('viewer@familyroots.heritage');
        }

        if (viewerUser) {
          if (viewerUser.status === UserStatus.SUSPENDED) {
            throw new UnauthorizedError('This viewer account has been deactivated. Please contact Master Admin.');
          }
          return this.issueSessionResponse(viewerUser, Role.VIEWER, data, targetFamilyId);
        }
      }

      await auditService.log(
        undefined,
        'unauthenticated',
        AuditAction.SECURITY_VIOLATION,
        'User',
        identifier,
        {
          attempt: 'VIEWER_LOGIN_FAILURE',
          email: identifier,
          reason: 'Incorrect Viewer password',
          ip: data.ip,
          userAgent: data.userAgent,
        }
      );

      throw new UnauthorizedError('Invalid login code or password. Please verify your credentials and try again.');
    }

    // 4. Existing Active User Account in MongoDB
    const user = await userRepository.findByEmail(identifier);

    if (user && user.email === identifier && user.passwordHash) {
      if (user.status === UserStatus.SUSPENDED) {
        throw new UnauthorizedError('This user account has been deactivated. Please contact administrator.');
      }
      const isValidPassword = await SecurityUtils.comparePassword(cleanLoginPass, user.passwordHash);
      if (isValidPassword) {
        const userRole = user.role || Role.ADMIN;
        return this.issueSessionResponse(user, userRole, data, user.familyTreeId);
      }
    }

    await auditService.log(
      undefined,
      'unauthenticated',
      AuditAction.SECURITY_VIOLATION,
      'User',
      identifier,
      {
        attempt: 'LOGIN_FAILURE',
        email: identifier,
        reason: 'Invalid credentials or account not registered',
        ip: data.ip,
        userAgent: data.userAgent,
      }
    );

    throw new UnauthorizedError('Account not registered or invalid credentials. Please sign up or contact Master Admin.');
  }

  /**
   * Master Admin Login endpoint helper - strictly requires valid Master Admin credentials
   */
  async masterLogin(data: { email?: string; password?: string; ip?: string; userAgent?: string }) {
    const rawEmail = asTrimmedString(data.email).toLowerCase();
    const cleanPass = asTrimmedString(data.password);

    if (!rawEmail || !cleanPass) {
      throw new ValidationError('Master Admin email and password are required.');
    }

    const superCreds = await superAdminCredentialRepository.getCredentials();
    if (!superCreds || !superCreds.passwordHash) {
      await auditService.log(
        undefined,
        'unauthenticated',
        AuditAction.SECURITY_VIOLATION,
        'User',
        rawEmail,
        {
          attempt: 'MASTER_LOGIN_FAILURE',
          email: rawEmail,
          reason: 'Master Admin credentials not initialized',
          ip: data.ip,
          userAgent: data.userAgent,
        }
      );
      throw new UnauthorizedError('Invalid Master Admin email or password. Please check your credentials.');
    }

    const activeSuperEmail = superCreds.email.trim().toLowerCase();
    const isEmailMatch = rawEmail === activeSuperEmail;

    if (!isEmailMatch) {
      await auditService.log(
        undefined,
        'unauthenticated',
        AuditAction.SECURITY_VIOLATION,
        'User',
        rawEmail,
        {
          attempt: 'MASTER_LOGIN_FAILURE',
          email: rawEmail,
          reason: 'Invalid Master Admin email',
          ip: data.ip,
          userAgent: data.userAgent,
        }
      );
      throw new UnauthorizedError('Invalid Master Admin email or password. Please check your credentials.');
    }

    const isPasswordValid = await SecurityUtils.comparePassword(cleanPass, superCreds.passwordHash);
    if (!isPasswordValid) {
      await auditService.log(
        undefined,
        'unauthenticated',
        AuditAction.SECURITY_VIOLATION,
        'User',
        rawEmail,
        {
          attempt: 'MASTER_LOGIN_FAILURE',
          email: rawEmail,
          reason: 'Invalid Master Admin password',
          ip: data.ip,
          userAgent: data.userAgent,
        }
      );
      throw new UnauthorizedError('Invalid Master Admin email or password. Please check your credentials.');
    }

    const { User } = await import('../models/User.ts');
    let superUser =
      (await userRepository.findByEmail(activeSuperEmail)) ||
      (await User.findOne({ role: Role.SUPER_ADMIN }));

    if (!superUser) {
      try {
        superUser = await User.create({
          email: activeSuperEmail,
          passwordHash: superCreds.passwordHash,
          displayName: 'Platform Master Admin',
          role: Role.SUPER_ADMIN,
          status: UserStatus.ACTIVE,
        });
      } catch {
        superUser = await User.findOne({ role: Role.SUPER_ADMIN });
      }
    } else if (superUser.email !== activeSuperEmail) {
      const conflict = await userRepository.findByEmail(activeSuperEmail);
      if (conflict) {
        superUser = conflict;
      } else {
        superUser.email = activeSuperEmail;
        await superUser.save().catch(() => {});
      }
    }

    if (!superUser) {
      throw new UnauthorizedError('Master Admin account could not be initialized.');
    }

    return this.issueSessionResponse(superUser, Role.SUPER_ADMIN, data);
  }

  /**
   * Non-production helper used exclusively by /api/auth/demo-session (blocked in production).
   */
  async createDemoSessionForRole(
    email: string,
    role: Role,
    meta: { ip?: string; userAgent?: string }
  ) {
    if (process.env.NODE_ENV === 'production') {
      throw new ForbiddenError('Demo sessions are disabled in production.');
    }
    if (role === Role.SUPER_ADMIN) {
      throw new ForbiddenError('Master Admin demo sessions are not permitted.');
    }
    const user = await userRepository.findByEmail(email);
    if (!user) {
      throw new UnauthorizedError('Demo account not found.');
    }
    return this.issueSessionResponse(user, role, meta, user.familyTreeId);
  }

  /**
   * Creates an active Admin impersonation session for Master Admin inspecting a tree
   */
  async createImpersonationSession(data: {
    familyTreeId: string;
    adminEmail: string;
    customerName: string;
    familyTreeName: string;
  }) {
    const { User } = await import('../models/User.ts');
    let adminUser = await userRepository.findByEmail(data.adminEmail);
    if (!adminUser) {
      adminUser = await User.findOne({
        familyTreeId: data.familyTreeId,
        role: Role.ADMIN,
      });
    }
    if (!adminUser) {
      const randomSecret = SecurityUtils.generateSecureRandomString(24);
      adminUser = await User.create({
        email: data.adminEmail,
        passwordHash: await SecurityUtils.hashPassword(randomSecret),
        displayName: `${data.customerName} (Admin)`,
        role: Role.ADMIN,
        familyTreeId: data.familyTreeId,
        status: UserStatus.ACTIVE,
      });
    }

    return this.issueSessionResponse(adminUser, Role.ADMIN, {}, data.familyTreeId);
  }

  /**
   * Rotates a refresh token: invalidates old token, issues new access + refresh pair.
   * Includes token reuse detection: revokes all tokens if an already-revoked token is used.
   */
  async refreshToken(data: { refreshToken: string; ip?: string; userAgent?: string }) {
    if (!data.refreshToken || typeof data.refreshToken !== 'string') {
      throw new UnauthorizedError('Refresh token is required');
    }

    const tokenHash = SecurityUtils.hashToken(data.refreshToken);
    const existingToken = await refreshTokenRepository.findByTokenHash(tokenHash);

    if (!existingToken) {
      throw new UnauthorizedError('Invalid refresh token');
    }

    if (existingToken.revokedAt) {
      logger.warn(
        { userId: existingToken.userId, tokenHash },
        'Revoked refresh token reuse detected! Revoking all user refresh tokens as a security countermeasure.'
      );
      await refreshTokenRepository.revokeAllForUser(existingToken.userId);
      throw new UnauthorizedError('Invalid or reused refresh token. Please sign in again.');
    }

    if (new Date() > existingToken.expiresAt) {
      throw new UnauthorizedError('Refresh token has expired. Please sign in again.');
    }

    const user = await userRepository.findById(existingToken.userId);
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedError('User account not found or inactive');
    }

    const newAccessToken = SecurityUtils.generateAccessToken(user);
    const { rawToken: newRawToken, tokenHash: newTokenHash, expiresAt: newExpiresAt } =
      SecurityUtils.generateRefreshTokenBundle();

    await refreshTokenRepository.revoke(tokenHash, newTokenHash);

    await refreshTokenRepository.create({
      userId: user._id,
      tokenHash: newTokenHash,
      expiresAt: newExpiresAt,
      familyId: existingToken.familyId,
    });

    return {
      accessToken: newAccessToken,
      refreshToken: newRawToken,
    };
  }

  /**
   * Revokes the current refresh token on user logout.
   */
  async logout(data: { refreshToken?: string; userId?: string }) {
    if (data.refreshToken && typeof data.refreshToken === 'string') {
      const tokenHash = SecurityUtils.hashToken(data.refreshToken);
      await refreshTokenRepository.revoke(tokenHash);
    }

    if (data.userId) {
      await auditService.log(
        undefined,
        data.userId,
        AuditAction.USER_LOGOUT,
        'User',
        data.userId
      );
    }

    return { success: true };
  }

  /**
   * Retrieves profile and family memberships for the currently authenticated user.
   */
  async getCurrentUser(userId: string) {
    const user = await userRepository.findById(userId);
    if (!user) {
      throw new NotFoundError('User not found');
    }

    const memberships = await membershipRepository.findByUser(userId);

    const { FamilyMember } = await import('../models/FamilyMember.ts');
    let linkedMember = await FamilyMember.findOne({ linkedUserId: user._id });
    if (!linkedMember && user.email) {
      linkedMember = await FamilyMember.findOne({
        $or: [
          { registeredEmail: user.email.toLowerCase().trim() },
          { email: user.email.toLowerCase().trim() },
        ],
      });
    }

    return {
      user: {
        id: user._id.toString(),
        email: user.email,
        displayName: user.displayName,
        avatar: user.avatar,
        status: user.status,
        lastLoginAt: user.lastLoginAt,
        memberId: linkedMember ? linkedMember._id.toString() : undefined,
        linkedMemberId: linkedMember ? linkedMember._id.toString() : undefined,
      },
      member: linkedMember ? linkedMember.toObject() : undefined,
      memberships,
    };
  }

  /**
   * Ensures that the requested demo user exists in non-production environments.
   */
  async ensureDemoUser(role: Role = Role.ADMIN, targetFamilyTreeId?: string): Promise<{ email: string }> {
    if (process.env.NODE_ENV === 'production') {
      throw new ForbiddenError('Demo user seeding is disabled in production.');
    }

    const isSuperAdmin = role === Role.SUPER_ADMIN;
    const isViewer = role === Role.VIEWER;

    let email = 'dev@familyroots.heritage';
    let displayName = 'Kiran Pattara (Admin)';
    let avatar = 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150';
    let defaultPass = 'FamilyRoots#2026';

    if (isSuperAdmin) {
      email = (process.env.MASTER_ADMIN_EMAIL || 'familyroots@masterlogin.com').trim().toLowerCase();
      displayName = 'Platform Master Admin';
      avatar = 'https://images.unsplash.com/photo-1570295999919-56ceb5ecca61?w=150';
      defaultPass = (
        process.env.MASTER_ADMIN_INITIAL_PASSWORD ||
        (process.env.NODE_ENV !== 'production' ? 'FamilyRoots@masterlogin.com' : '')
      ).trim();
    } else if (isViewer) {
      email = 'viewer@familyroots.heritage';
      displayName = 'Aarav Pattara (Viewer)';
      avatar = 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150';
      defaultPass = 'FamilyRoots#2026';
    }

    let user = await userRepository.findByEmail(email);
    if (!user) {
      const passwordHash = await SecurityUtils.hashPassword(defaultPass);
      user = await userRepository.create({
        email,
        passwordHash,
        displayName,
        avatar,
        role,
        familyTreeId: targetFamilyTreeId,
        status: UserStatus.ACTIVE,
      });
    } else {
      let needsSave = false;
      if (user.role !== role) {
        user.role = role;
        needsSave = true;
      }
      if (targetFamilyTreeId && user.familyTreeId !== targetFamilyTreeId) {
        user.familyTreeId = targetFamilyTreeId;
        needsSave = true;
      }
      if (needsSave) await user.save();
    }

    if (!isSuperAdmin) {
      const { Family } = await import('../models/Family.ts');
      const { FamilyMembership } = await import('../models/FamilyMembership.ts');
      const family = targetFamilyTreeId
        ? await Family.findById(targetFamilyTreeId)
        : (await Family.findOne({ name: 'Pattara Family' })) || (await Family.findOne({}));

      if (family) {
        const membership = await FamilyMembership.findOne({
          userId: user._id,
          familyId: family._id,
        });
        const targetRole = isViewer ? Role.VIEWER : Role.ADMIN;
        const targetPermissions = DEFAULT_ROLE_PERMISSIONS[targetRole] || [];

        if (!membership) {
          await FamilyMembership.create({
            userId: user._id,
            familyId: family._id,
            role: targetRole,
            status: 'ACTIVE',
            permissions: targetPermissions,
          });
        } else if (membership.role !== targetRole) {
          membership.role = targetRole;
          membership.permissions = targetPermissions;
          await membership.save();
        }
      }
    }

    return { email };
  }

  /**
   * Ensures three-tier authentication metadata and tenant records are synchronized in MongoDB.
   * - In production: never seeds hardcoded demo accounts or passwords; only bootstraps
   *   SuperAdminCredential from MASTER_ADMIN_INITIAL_PASSWORD env var if absent.
   * - In non-production: ensures baseline dev tenant & accounts exist on fresh ephemeral DBs
   *   without overwriting already-migrated credentials.
   */
  async ensureThreeTierSeed(): Promise<void> {
    try {
      const isProduction = process.env.NODE_ENV === 'production';
      const { Family } = await import('../models/Family.ts');
      const { User } = await import('../models/User.ts');
      const { FamilyMembership } = await import('../models/FamilyMembership.ts');

      // Ensure environment-based Master Admin bootstrap when explicitly configured
      await superAdminCredentialRepository.ensureFromEnvironment();

      let superCreds = await superAdminCredentialRepository.getCredentials();
      let superUser =
        (superCreds ? await userRepository.findByEmail(superCreds.email) : null) ||
        (await User.findOne({ role: Role.SUPER_ADMIN }));

      if (!isProduction) {
        // 1. One-time idempotent reset to enforce the single canonical Master Admin account
        const { SuperAdminCredential, SUPER_ADMIN_SINGLETON_KEY } = await import(
          '../models/SuperAdminCredential.ts'
        );
        const { AuditLog } = await import('../models/AuditLog.ts');
        const syncMarkerId = 'MASTER_ADMIN_SINGLE_ACCOUNT_SYNC_V2';
        const canonicalEmail = 'familyroots@masterlogin.com';
        const hasSynced = await AuditLog.exists({
          entityType: 'SuperAdminCredential',
          entityId: syncMarkerId,
        });

        if (!hasSynced) {
          const freshHash = await SecurityUtils.hashPassword('FamilyRoots@masterlogin.com');

          // Remove any stray/duplicate credential documents
          await SuperAdminCredential.deleteMany({
            singletonKey: { $ne: SUPER_ADMIN_SINGLETON_KEY },
          });
          superCreds = await superAdminCredentialRepository.upsertCredentials(
            canonicalEmail,
            freshHash
          );

          // Deduplicate and synchronize User documents with SUPER_ADMIN role
          const allSuperUsers = await User.find({ role: Role.SUPER_ADMIN }).sort({ createdAt: 1 });
          let keptUser =
            allSuperUsers.find((u) => u.email.toLowerCase().trim() === canonicalEmail) ||
            allSuperUsers[0] ||
            null;

          if (!keptUser) {
            keptUser = await User.create({
              email: canonicalEmail,
              passwordHash: freshHash,
              displayName: 'Platform Master Admin',
              role: Role.SUPER_ADMIN,
              status: UserStatus.ACTIVE,
            });
          } else {
            const conflictingUser = await User.findOne({
              email: canonicalEmail,
              _id: { $ne: keptUser._id },
            });
            if (conflictingUser) {
              await refreshTokenRepository.revokeAllForUser(conflictingUser._id);
              await User.deleteOne({ _id: conflictingUser._id });
            }
            keptUser.email = canonicalEmail;
            keptUser.passwordHash = freshHash;
            keptUser.role = Role.SUPER_ADMIN;
            keptUser.status = UserStatus.ACTIVE;
            await keptUser.save();
            await refreshTokenRepository.revokeAllForUser(keptUser._id);
          }

          const duplicateSuperIds = allSuperUsers
            .filter((u) => !u._id.equals(keptUser!._id))
            .map((u) => u._id);

          if (duplicateSuperIds.length > 0) {
            for (const dupId of duplicateSuperIds) {
              await refreshTokenRepository.revokeAllForUser(dupId);
            }
            await User.deleteMany({ _id: { $in: duplicateSuperIds } });
          }

          superUser = keptUser;

          await AuditLog.create({
            actorUserId: 'system',
            action: AuditAction.ROLE_CHANGED,
            entityType: 'SuperAdminCredential',
            entityId: syncMarkerId,
            metadata: {
              email: canonicalEmail,
              duplicatesRemoved: duplicateSuperIds.length,
            },
          });

          logger.info(
            { duplicatesRemoved: duplicateSuperIds.length },
            'Synchronized single canonical Master Admin account in MongoDB'
          );
        }

        // Ensure dev Master Admin exists only when no SuperAdminCredential is present yet
        if (!superCreds) {
          await this.ensureDemoUser(Role.SUPER_ADMIN);
          superUser = await User.findOne({ role: Role.SUPER_ADMIN });
          if (superUser?.passwordHash) {
            superCreds = await superAdminCredentialRepository.upsertCredentials(
              superUser.email,
              superUser.passwordHash
            );
          }
        } else if (!superUser) {
          superUser = await User.create({
            email: superCreds.email,
            passwordHash: superCreds.passwordHash,
            displayName: 'Platform Master Admin',
            role: Role.SUPER_ADMIN,
            status: UserStatus.ACTIVE,
          });
        }

        // 2. Ensure baseline dev tenant CUST-1001 only if no tenants exist yet
        const tenantCount = await customerTenantRepository.count();
        if (tenantCount === 0) {
          let family = await Family.findOne({ name: 'Pattara Family' });
          if (!family) {
            family = await Family.findOne({});
          }
          if (!family) {
            family = await Family.create({
              name: 'Pattara Family',
              description: 'Centuries of heritage spanning Kerala and Karnataka.',
              originPlace: 'Palakkad, Kerala',
              motto: 'Roots in the Earth, Branches to the Sky',
              createdBy: superUser?._id || new Types.ObjectId(),
              settings: {
                defaultMemberVisibility: 'FAMILY',
                allowMemberInvitations: true,
                allowPublicProfiles: false,
                timezone: 'UTC',
                dateFormat: 'YYYY-MM-DD',
              },
            });
          }

          const familyId = family._id.toString();
          const adminPassHash = await SecurityUtils.hashPassword('FamilyRoots#2026');
          const viewerPassHash = await SecurityUtils.hashPassword('FamilyRoots#2026');

          await customerTenantRepository.create({
            customerId: 'CUST-1001',
            customerName: 'Kiran Pattara',
            customerEmail: 'admin@pattara.heritage',
            customerMobile: '',
            adminCode: 'ADM-1001',
            adminEmail: 'admin@pattara.heritage',
            adminPasswordHash: adminPassHash,
            viewerLoginCode: 'VIEW-1001',
            viewerPasswordHash: viewerPassHash,
            familyTreeName: 'Pattara Family',
            familyTreeId: family._id,
          });

          await this.ensureDemoUser(Role.ADMIN, familyId);
          await this.ensureDemoUser(Role.VIEWER, familyId);
          logger.info('Pre-seeded development tenant CUST-1001 in MongoDB');
        }
      }

      // Synchronize all existing MongoDB CustomerTenant records with their Family, Users, and Memberships
      const allTenants = await customerTenantRepository.findAll();
      for (const tenant of allTenants) {
        let custFamily = await Family.findById(tenant.familyTreeId);
        if (!custFamily) {
          custFamily = await Family.create({
            _id: tenant.familyTreeId,
            name: tenant.familyTreeName || `${tenant.customerName}'s Family`,
            description: `Heritage family tree for ${tenant.customerName}`,
            originPlace: 'Heritage Archive',
            createdBy: superUser?._id || new Types.ObjectId(),
            settings: {
              defaultMemberVisibility: 'FAMILY',
              allowMemberInvitations: true,
              allowPublicProfiles: false,
              timezone: 'UTC',
              dateFormat: 'YYYY-MM-DD',
            },
          });
        }

        const custAdminEmail =
          tenant.adminEmail || `${tenant.adminCode.toLowerCase()}@familyroots.heritage`;
        let custAdminUser = await userRepository.findByEmail(custAdminEmail);
        if (!custAdminUser) {
          custAdminUser = await userRepository.create({
            email: custAdminEmail,
            passwordHash: tenant.adminPasswordHash,
            displayName: `${tenant.customerName} (Admin)`,
            role: Role.ADMIN,
            familyTreeId: custFamily._id.toString(),
            status: UserStatus.ACTIVE,
          });
        } else if (
          custAdminUser.status === UserStatus.ACTIVE &&
          custAdminUser.familyTreeId !== custFamily._id.toString()
        ) {
          custAdminUser.familyTreeId = custFamily._id.toString();
          await custAdminUser.save();
        }

        if (custAdminUser.status === UserStatus.ACTIVE) {
          await FamilyMembership.findOneAndUpdate(
            { userId: custAdminUser._id, familyId: custFamily._id },
            {
              $setOnInsert: {
                userId: custAdminUser._id,
                familyId: custFamily._id,
                role: Role.ADMIN,
                status: 'ACTIVE',
                permissions: DEFAULT_ROLE_PERMISSIONS[Role.ADMIN],
              },
            },
            { upsert: true }
          );
        }

        const viewerEmail = `${tenant.viewerLoginCode.toLowerCase()}@familyroots.heritage`;
        let custViewerUser = await userRepository.findByEmail(viewerEmail);
        if (!custViewerUser && tenant.viewerPasswordHash) {
          custViewerUser = await userRepository.create({
            email: viewerEmail,
            passwordHash: tenant.viewerPasswordHash,
            displayName: `${tenant.familyTreeName} Viewer`,
            role: Role.VIEWER,
            familyTreeId: custFamily._id.toString(),
            status: UserStatus.ACTIVE,
          });
        }

        if (custViewerUser && custViewerUser.status === UserStatus.ACTIVE) {
          await FamilyMembership.findOneAndUpdate(
            { userId: custViewerUser._id, familyId: custFamily._id },
            {
              $setOnInsert: {
                userId: custViewerUser._id,
                familyId: custFamily._id,
                role: Role.VIEWER,
                status: 'ACTIVE',
                permissions: DEFAULT_ROLE_PERMISSIONS[Role.VIEWER],
              },
            },
            { upsert: true }
          );
        }
      }

      // Ensure SequenceCounter reflects at least the highest existing CUST-<N> record
      await sequenceCounterRepository.syncFromExistingTenants();

      logger.info('Three-tier authentication & MongoDB tenant synchronization complete.');
    } catch (seedErr) {
      logger.info({ seedErr }, 'Three-tier seeding note');
    }
  }

  /**
   * Updates Super Admin Email and/or Password in MongoDB SuperAdminCredential and User.
   */
  async updateSuperAdminAccount(data: { email: string; password?: string }) {
    const newEmail = asTrimmedString(data.email).toLowerCase();
    if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      throw new ValidationError('A valid Master Admin email address is required');
    }

    let passwordHash: string | undefined;
    const rawPassword = asTrimmedString(data.password);
    if (rawPassword.length > 0) {
      if (rawPassword.length < 4) {
        throw new ValidationError('Master Admin password must be at least 4 characters long');
      }
      passwordHash = await SecurityUtils.hashPassword(rawPassword);
    }

    const { User } = await import('../models/User.ts');

    await runInTransaction(async (session) => {
      const existingCreds = await superAdminCredentialRepository.getCredentials(session);

      if (!existingCreds && !passwordHash) {
        throw new ValidationError('Master Admin password is required to initialize credentials');
      }

      await superAdminCredentialRepository.upsertCredentials(newEmail, passwordHash, { session });

      let superUser = await User.findOne({ role: Role.SUPER_ADMIN }).session(session || null).exec();

      if (superUser) {
        superUser.email = newEmail;
        if (passwordHash) {
          superUser.passwordHash = passwordHash;
        }
        await superUser.save({ session: session || undefined });

        if (passwordHash) {
          await refreshTokenRepository.revokeAllForUser(superUser._id);
        }
      } else {
        const initialHash = passwordHash || existingCreds!.passwordHash;
        await User.create(
          [
            {
              email: newEmail,
              passwordHash: initialHash,
              displayName: 'Platform Master Admin',
              role: Role.SUPER_ADMIN,
              status: UserStatus.ACTIVE,
            },
          ],
          { session: session || undefined }
        );
      }
    });

    logger.info({ email: newEmail }, 'Super Admin account updated successfully in MongoDB');
    return { email: newEmail };
  }

  /**
   * Strictly resolves the CustomerTenant belonging to the requesting user/family.
   * Never falls back to an unrelated tenant record.
   */
  private async resolveExactTenantForUser(
    user: { _id: Types.ObjectId; email: string; role?: Role; familyTreeId?: string },
    requestedFamilyTreeId?: string
  ) {
    const targetFamilyId = asTrimmedString(requestedFamilyTreeId) || asTrimmedString(user.familyTreeId);

    if (targetFamilyId) {
      if (!Types.ObjectId.isValid(targetFamilyId)) {
        throw new NotFoundError('No customer record associated with this family vault');
      }

      // Enforce tenant isolation: regular Admins can only access their own family vault
      if (user.role !== Role.SUPER_ADMIN) {
        const membership = await membershipRepository.findByUserAndFamily(user._id, targetFamilyId);
        const matchesAssignedTree = user.familyTreeId === targetFamilyId;
        if ((!membership || membership.status !== 'ACTIVE') && !matchesAssignedTree) {
          throw new ForbiddenError('You do not have access to this family vault credentials');
        }
      }

      const tenant = await customerTenantRepository.findByFamilyTreeId(targetFamilyId);
      if (tenant) {
        return tenant;
      }
    }

    if (user.email) {
      const tenantByEmail = await customerTenantRepository.findByAdminCodeOrEmail(user.email);
      if (tenantByEmail) {
        if (!targetFamilyId || tenantByEmail.familyTreeId.toString() === targetFamilyId) {
          return tenantByEmail;
        }
      }
    }

    throw new NotFoundError('No customer record associated with this family vault');
  }

  /**
   * Retrieves access credentials and locked login codes for a family vault
   */
  async getAccessCredentials(userId: string, familyTreeId?: string) {
    const user = await userRepository.findById(userId);
    if (!user) {
      throw new NotFoundError('User account not found');
    }

    const tenant = await this.resolveExactTenantForUser(user, familyTreeId);

    return {
      customerId: tenant.customerId,
      customerName: tenant.customerName,
      familyTreeName: tenant.familyTreeName,
      familyTreeId: tenant.familyTreeId.toString(),
      adminCode: tenant.adminCode,
      viewerCode: tenant.viewerLoginCode,
      adminEmail: tenant.adminEmail,
      isCodesLocked: true,
    };
  }

  /**
   * Updates Admin and/or Viewer login passwords for a family vault
   */
  async updateAccessCredentials(
    userId: string,
    data: {
      currentPassword?: string;
      adminPassword?: string;
      viewerPassword?: string;
      adminCode?: string;
      viewerCode?: string;
      familyTreeId?: string;
    }
  ) {
    const user = await userRepository.findById(userId);
    if (!user) {
      throw new NotFoundError('User account not found');
    }

    if (user.role !== Role.ADMIN && user.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenError('Only Administrators can update vault credentials');
    }

    const cleanCurrentPass = asTrimmedString(data.currentPassword);
    if (!cleanCurrentPass) {
      throw new ValidationError('Current password is required to update access passwords.');
    }

    const tenant = await this.resolveExactTenantForUser(user, data.familyTreeId);

    // Verify current password strictly against active password hash
    let isCurrentPasswordValid = false;
    if (tenant.adminPasswordHash) {
      isCurrentPasswordValid = await SecurityUtils.comparePassword(
        cleanCurrentPass,
        tenant.adminPasswordHash
      );
    } else if (user.passwordHash) {
      isCurrentPasswordValid = await SecurityUtils.comparePassword(cleanCurrentPass, user.passwordHash);
    }

    if (!isCurrentPasswordValid) {
      throw new UnauthorizedError('Current password is incorrect. Please verify and try again.');
    }

    const cleanAdminPass = asTrimmedString(data.adminPassword);
    const cleanViewerPass = asTrimmedString(data.viewerPassword);

    if (!cleanAdminPass && !cleanViewerPass) {
      throw new ValidationError('At least one password (admin or viewer) must be provided');
    }

    let adminHash: string | undefined;
    let viewerHash: string | undefined;

    if (cleanAdminPass) {
      if (cleanAdminPass.length < 4) {
        throw new ValidationError('Admin password must be at least 4 characters long');
      }
      adminHash = await SecurityUtils.hashPassword(cleanAdminPass);
    }

    if (cleanViewerPass) {
      if (cleanViewerPass.length < 4) {
        throw new ValidationError('Viewer password must be at least 4 characters long');
      }
      viewerHash = await SecurityUtils.hashPassword(cleanViewerPass);
    }

    const { User } = await import('../models/User.ts');
    const { RefreshToken } = await import('../models/RefreshToken.ts');
    const tenantFamilyId = tenant.familyTreeId.toString();

    await runInTransaction(async (session) => {
      await customerTenantRepository.updatePasswords(
        tenant.customerId,
        {
          adminPasswordHash: adminHash,
          viewerPasswordHash: viewerHash,
        },
        session
      );

      if (adminHash) {
        user.passwordHash = adminHash;
        await user.save({ session: session || undefined });

        const adminIdsToRevoke: Types.ObjectId[] = [user._id];
        if (tenant.adminEmail && tenant.adminEmail.toLowerCase() !== user.email.toLowerCase()) {
          const custAdminUser = await User.findOne({ email: tenant.adminEmail })
            .session(session || null)
            .exec();
          if (custAdminUser) {
            custAdminUser.passwordHash = adminHash;
            await custAdminUser.save({ session: session || undefined });
            adminIdsToRevoke.push(custAdminUser._id);
          }
        }

        await RefreshToken.updateMany(
          { userId: { $in: adminIdsToRevoke }, revokedAt: null },
          { $set: { revokedAt: new Date() } },
          { session: session || undefined }
        ).exec();
      }

      if (viewerHash) {
        const viewerEmail = `${tenant.viewerLoginCode.toLowerCase()}@familyroots.heritage`;
        let viewerUser = await User.findOne({ email: viewerEmail }).session(session || null).exec();
        if (!viewerUser) {
          viewerUser = await User.findOne({ familyTreeId: tenantFamilyId, role: Role.VIEWER })
            .session(session || null)
            .exec();
        }
        if (viewerUser) {
          viewerUser.passwordHash = viewerHash;
          viewerUser.tokenVersion = (viewerUser.tokenVersion || 0) + 1;
          await viewerUser.save({ session: session || undefined });
          await RefreshToken.updateMany(
            { userId: viewerUser._id, revokedAt: null },
            { $set: { revokedAt: new Date() } },
            { session: session || undefined }
          ).exec();
        }
      }
    });

    logger.info(
      { customerId: tenant.customerId, adminUpdated: Boolean(adminHash), viewerUpdated: Boolean(viewerHash) },
      'Customer vault credentials updated successfully in MongoDB'
    );

    return {
      success: true,
      message: 'Access credentials updated successfully',
      customerId: tenant.customerId,
    };
  }
}

export const authService = new AuthService();

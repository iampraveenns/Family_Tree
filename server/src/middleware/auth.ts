import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { SecurityUtils } from '../utils/security.ts';
import { userRepository } from '../repositories/userRepository.ts';
import { User } from '../models/User.ts';
import { membershipRepository } from '../repositories/membershipRepository.ts';
import { familyRepository } from '../repositories/familyRepository.ts';
import { Family } from '../models/Family.ts';
import { authorizationService } from '../services/authorizationService.ts';
import { auditService } from '../services/auditService.ts';
import { UnauthorizedError, ForbiddenError } from '../utils/errors.ts';
import { Permission, Role, AuditAction, hasPermission, UserStatus, DEFAULT_ROLE_PERMISSIONS, normalizeRole } from '../constants/index.ts';
import { IFamilyMembership } from '../models/FamilyMembership.ts';

export interface AuthenticatedUser {
  userId: string;
  email: string;
  displayName: string;
  status: UserStatus;
  role: Role;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      membership?: IFamilyMembership;
    }
  }
}

/**
 * Helper to determine if running under a unit/integration test runner.
 */
const getIsTest = () => process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined;

/**
 * Authentication middleware: Reads Bearer token, verifies JWT signature, expiration,
 * user existence, and tokenVersion. Sets req.user ONLY for genuinely authenticated users.
 * Never falls back to a default user or hardcoded token prefix.
 */
export const authenticate = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next();
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return next();
    }

    try {
      const payload = SecurityUtils.verifyAccessToken(token);
      if (!payload?.sub) {
        return next();
      }

      const user = await userRepository.findById(payload.sub);
      if (!user) {
        return next();
      }

      // Invalidate if tokenVersion has changed (e.g. forced password reset/session wipe)
      if (payload.tokenVersion !== undefined && user.tokenVersion !== undefined) {
        if (payload.tokenVersion !== user.tokenVersion) {
          return next();
        }
      }

      req.user = {
        userId: user._id.toString(),
        email: user.email,
        displayName: user.displayName,
        status: user.status,
        role: user.role || Role.VIEWER,
      };
    } catch {
      // Invalid, malformed, tampered, or expired JWT — leave req.user undefined
    }

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Enforces that the request must come from an authenticated, active user.
 */
export const requireAuthentication = (req: Request, _res: Response, next: NextFunction) => {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access this resource');
    }

    if (req.user.status === UserStatus.SUSPENDED) {
      throw new ForbiddenError('Your account has been suspended');
    }

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Enforces that the authenticated user holds the server-verified SUPER_ADMIN role.
 * Rejects regular Admins, Viewers, and unauthenticated callers.
 */
export const requireSuperAdmin = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access Master Admin resources');
    }

    if (req.user.status === UserStatus.SUSPENDED) {
      throw new ForbiddenError('Your account has been suspended');
    }

    // Re-verify authoritative role from the database user record
    const dbUser = await userRepository.findById(req.user.userId);
    if (!dbUser || dbUser.status === UserStatus.SUSPENDED) {
      throw new UnauthorizedError('Authenticated user account is no longer active');
    }

    if (dbUser.role !== Role.SUPER_ADMIN) {
      await auditService.log(
        undefined,
        req.user.userId,
        AuditAction.PERMISSION_DENIED,
        'SuperAdmin',
        req.originalUrl,
        { requiredRole: Role.SUPER_ADMIN, userRole: dbUser.role }
      );
      throw new ForbiddenError('Forbidden: Master Admin (SUPER_ADMIN) privileges are required');
    }

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Resolves a valid family and verifies an active membership for the authenticated user.
 * Enforces strict tenant isolation: users can only access families they belong to.
 */
export async function resolveFamilyAndEnsureMembership(
  userId: string,
  rawFamilyId: string | undefined,
  _isTest: boolean
): Promise<{ family: any; familyId: string; membership: any }> {
  let familyId = String(rawFamilyId || '').trim();

  // 1. Look up the requested family explicitly if provided
  let family: any = null;
  if (familyId) {
    if (Types.ObjectId.isValid(familyId)) {
      family = await familyRepository.findById(familyId);
    } else {
      family = await Family.findOne({ name: familyId }).exec();
      if (family) {
        familyId = family._id.toString();
      }
    }
  } else {
    // Only fall back to the user's own families when no familyId was specified
    const userFamilies = await familyRepository.findAvailableToUser(userId);
    if (userFamilies && userFamilies.length > 0) {
      family = userFamilies[0];
      familyId = family._id.toString();
    }
  }

  if (!family) {
    throw new ForbiddenError('Active family vault could not be found or you do not have access');
  }

  // 2. Verify active membership exists for this user in this family
  let membership = await membershipRepository.findByUserAndFamily(userId, familyId);
  if (!membership || membership.status !== 'ACTIVE') {
    // Only self-heal membership if this user is explicitly the family creator
    const isOwner = family.createdBy && family.createdBy.toString() === userId;
    if (isOwner) {
      if (!membership) {
        membership = await membershipRepository.create({
          userId: new Types.ObjectId(userId),
          familyId: new Types.ObjectId(familyId),
          role: Role.FAMILY_OWNER,
          status: 'ACTIVE',
          permissions: DEFAULT_ROLE_PERMISSIONS[Role.FAMILY_OWNER],
        });
      } else {
        membership = await membershipRepository.updateStatus(membership._id, 'ACTIVE');
      }
    } else {
      throw new ForbiddenError('You do not have an active membership in this family vault');
    }
  }

  return { family, familyId, membership };
}

/**
 * Enforces that the user has an active membership in the family specified in req.params.familyId.
 */
export const requireFamilyMembership = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const isTest = getIsTest();
    if (!req.user) {
      throw new UnauthorizedError('Authentication required to access family resources');
    }

    const rawFamilyId = req.params.familyId || req.body?.familyId || req.query?.familyId;
    const { familyId, membership } = await resolveFamilyAndEnsureMembership(
      req.user.userId,
      rawFamilyId,
      isTest
    );

    if (req.params.familyId) req.params.familyId = familyId;
    if (req.body?.familyId) req.body.familyId = familyId;
    req.membership = membership;

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Higher-order middleware factory requiring a specific base family permission.
 */
export const requirePermission = (permission: Permission) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const isTest = getIsTest();
      if (!req.membership) {
        if (!req.user) {
          throw new UnauthorizedError('Authentication required to access family resources');
        }
        const rawFamilyId = req.params.familyId || req.body?.familyId || req.query?.familyId;
        const { familyId, membership } = await resolveFamilyAndEnsureMembership(
          req.user.userId,
          rawFamilyId,
          isTest
        );

        if (req.params.familyId) req.params.familyId = familyId;
        if (req.body?.familyId) req.body.familyId = familyId;
        req.membership = membership;
      }

      const membership = req.membership!;
      const userHasPerm =
        hasPermission(membership.role, permission) ||
        (membership.permissions && membership.permissions.includes(permission));

      if (!userHasPerm) {
        const familyId = req.params.familyId || membership.familyId.toString();
        await auditService.log(
          familyId,
          req.user!.userId,
          AuditAction.PERMISSION_DENIED,
          'Family',
          familyId,
          { requiredPermission: permission, userRole: membership.role }
        );

        throw new ForbiddenError(
          `Permission denied: Role ${membership.role} lacks ${permission} capability`
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

/**
 * Enforces that the user has one of the specified family roles (e.g. FAMILY_OWNER, FAMILY_ADMIN).
 */
export const requireFamilyRoles = (allowedRoles: Role[]) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const isTest = getIsTest();
      if (!req.membership) {
        if (!req.user) {
          throw new UnauthorizedError('Authentication required to access family resources');
        }
        const rawFamilyId = req.params.familyId || req.body?.familyId || req.query?.familyId;
        const { familyId, membership } = await resolveFamilyAndEnsureMembership(
          req.user.userId,
          rawFamilyId,
          isTest
        );

        if (req.params.familyId) req.params.familyId = familyId;
        if (req.body?.familyId) req.body.familyId = familyId;
        req.membership = membership;
      }

      const userRole = normalizeRole(req.membership.role);
      const normalizedAllowed = allowedRoles.map((r) => normalizeRole(r));
      if (!normalizedAllowed.includes(userRole)) {
        const familyId = req.params.familyId || req.membership.familyId.toString();
        await auditService.log(
          familyId,
          req.user!.userId,
          AuditAction.PERMISSION_DENIED,
          'Family',
          familyId,
          { requiredRoles: allowedRoles, userRole: req.membership.role }
        );

        throw new ForbiddenError(
          `Permission denied: Only ${allowedRoles.join(' or ')} can perform this operation`
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

/**
 * Resource-scoped middleware: Evaluates whether user is authorized to manage a specific member.
 * Runs descendant traversal for Parent Managers and branch checks for Branch Managers.
 */
export const requireMemberScope = (permission: Permission) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required');
      }

      const familyId = req.params.familyId;
      const targetMemberId = req.params.memberId || req.params.id;

      if (!familyId || !targetMemberId) {
        return next();
      }

      const authCheck = await authorizationService.canManageMember(
        req.user.userId,
        familyId,
        targetMemberId,
        permission
      );

      if (!authCheck.allowed) {
        await auditService.log(
          familyId,
          req.user.userId,
          AuditAction.PERMISSION_DENIED,
          'FamilyMember',
          targetMemberId,
          { requiredPermission: permission, reason: authCheck.reason }
        );

        throw new ForbiddenError(authCheck.reason || 'Insufficient permissions for this family member');
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

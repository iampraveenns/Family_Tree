import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { customerTenantRepository } from '../repositories/customerTenantRepository.ts';
import { superAdminCredentialRepository } from '../repositories/superAdminCredentialRepository.ts';
import { sequenceCounterRepository, CUSTOMER_ID_SEQUENCE_KEY } from '../repositories/sequenceCounterRepository.ts';
import { Family } from '../models/Family.ts';
import { FamilyMember } from '../models/FamilyMember.ts';
import { FamilyMembership } from '../models/FamilyMembership.ts';
import { User } from '../models/User.ts';
import { Memory } from '../models/Memory.ts';
import { RefreshToken } from '../models/RefreshToken.ts';
import { SecurityUtils } from '../utils/security.ts';
import { runInTransaction } from '../utils/transaction.ts';
import { sendSuccess } from '../utils/apiResponse.ts';
import { ValidationError, ConflictError, NotFoundError } from '../utils/errors.ts';
import { Role, DEFAULT_ROLE_PERMISSIONS, UserStatus } from '../constants/index.ts';

function asTrimmedString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : typeof val === 'number' ? String(val).trim() : '';
}

export class SuperAdminController {
  /**
   * GET /api/super-admin/customers
   * Returns list of all customers and assigned family trees from MongoDB with live stats.
   */
  async getCustomers(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const tenants = await customerTenantRepository.findAll();

      const enriched = await Promise.all(
        tenants.map(async (tenant) => {
          let memberCount = 0;
          let memoryCount = 0;
          const activeTreeId = tenant.familyTreeId.toString();

          try {
            const [members, memories] = await Promise.all([
              FamilyMember.countDocuments({ familyId: tenant.familyTreeId }).exec(),
              Memory.countDocuments({ familyId: tenant.familyTreeId }).exec(),
            ]);
            memberCount = members;
            memoryCount = memories;
          } catch {
            // Keep resilient display if stats query fails
          }

          return {
            ...customerTenantRepository.toApiRecord(tenant),
            family_tree_id: activeTreeId,
            member_count: memberCount,
            memory_count: memoryCount,
          };
        })
      );

      sendSuccess(res, enriched);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/super-admin/customers
   * Provisions a new CustomerTenant, dedicated Family tree, Admin & Shared Viewer Users,
   * and FamilyMemberships atomically in MongoDB.
   */
  async createCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customerName = asTrimmedString(req.body.customer_name ?? req.body.customerName);
      const customerEmail = asTrimmedString(req.body.customer_email ?? req.body.customerEmail).toLowerCase();
      const customerMobile = asTrimmedString(req.body.customer_mobile ?? req.body.customerMobile);
      const requestedAdminCode = asTrimmedString(req.body.admin_code ?? req.body.adminCode).toUpperCase();
      const requestedAdminEmail = asTrimmedString(req.body.admin_email ?? req.body.adminEmail).toLowerCase();
      const rawAdminPassword = asTrimmedString(req.body.admin_password ?? req.body.adminPassword);
      const familyTreeName = asTrimmedString(req.body.family_tree_name ?? req.body.familyTreeName);
      const requestedCustomerId = asTrimmedString(req.body.customer_id ?? req.body.customerId).toUpperCase();
      const requestedViewerCode = asTrimmedString(
        req.body.viewer_login_code ?? req.body.viewerLoginCode
      ).toUpperCase();
      const rawViewerPassword = asTrimmedString(req.body.viewer_password ?? req.body.viewerPassword);

      if (!customerName) {
        throw new ValidationError('Customer Name is required');
      }
      if (!customerEmail) {
        throw new ValidationError('Customer Email is required');
      }
      if (!customerMobile) {
        throw new ValidationError('Customer Mobile Number is required');
      }
      if (!familyTreeName) {
        throw new ValidationError('Family Tree Name is required');
      }
      if (!rawAdminPassword) {
        throw new ValidationError('Admin Password is required');
      }
      if (!rawViewerPassword) {
        throw new ValidationError('Viewer Password is required');
      }

      const cleanAdminEmail = requestedAdminEmail || customerEmail;

      // Pre-hash passwords outside the transaction to minimize lock duration
      const [adminPasswordHash, viewerPasswordHash] = await Promise.all([
        SecurityUtils.hashPassword(rawAdminPassword),
        SecurityUtils.hashPassword(rawViewerPassword),
      ]);

      const creatorId =
        req.user?.userId && Types.ObjectId.isValid(req.user.userId)
          ? new Types.ObjectId(req.user.userId)
          : new Types.ObjectId();

      const createdTenant = await runInTransaction(async (session) => {
        const finalCustomerId =
          requestedCustomerId || (await sequenceCounterRepository.getNextCustomerId(session));

        // If a manual numeric CUST-<N> was provided, keep the atomic counter synchronized
        if (requestedCustomerId) {
          const numericSuffix = sequenceCounterRepository.extractCustomerNumber(requestedCustomerId);
          if (numericSuffix !== null) {
            await sequenceCounterRepository.syncMinimumSequence(
              CUSTOMER_ID_SEQUENCE_KEY,
              numericSuffix,
              session
            );
          }
        }

        const numMatch = finalCustomerId.match(/\d+/);
        const defaultSuffix = numMatch ? numMatch[0] : '1001';
        const finalAdminCode = requestedAdminCode || `ADM-${defaultSuffix}`;
        const finalViewerCode = requestedViewerCode || `VIEW-${defaultSuffix}`;

        // Enforce strict uniqueness across Customer ID, Admin Code, and Viewer Code
        const [dupCustomerId, dupAdminCode, dupViewerCode] = await Promise.all([
          customerTenantRepository.findByCustomerId(finalCustomerId, session),
          customerTenantRepository.findByAdminCode(finalAdminCode, session),
          customerTenantRepository.findByViewerCode(finalViewerCode, session),
        ]);

        if (dupCustomerId) {
          throw new ConflictError(`A customer with Customer ID ${finalCustomerId} already exists.`);
        }
        if (dupAdminCode) {
          throw new ConflictError(`An admin account with Admin Code ${finalAdminCode} already exists.`);
        }
        if (dupViewerCode) {
          throw new ConflictError(`A viewer account with Viewer Code ${finalViewerCode} already exists.`);
        }

        // Prevent hijacking an active Admin User belonging to another tenant
        const existingAdminUser = await User.findOne({ email: cleanAdminEmail })
          .session(session || null)
          .exec();
        if (existingAdminUser && existingAdminUser.status === UserStatus.ACTIVE) {
          const existingTenantForEmail = await customerTenantRepository.findByAdminCodeOrEmail(
            cleanAdminEmail,
            session
          );
          if (existingTenantForEmail) {
            throw new ConflictError(
              `An active customer admin account already exists for email ${cleanAdminEmail}.`
            );
          }
        }

        // 1. Establish the dedicated Family tree in MongoDB
        const [newFamily] = await Family.create(
          [
            {
              name: familyTreeName,
              description: `Family tree established for ${customerName}`,
              originPlace: '',
              motto: 'Heritage & Legacy',
              createdBy: creatorId,
              settings: {
                defaultMemberVisibility: 'FAMILY',
                allowMemberInvitations: true,
                allowPublicProfiles: false,
                timezone: 'UTC',
                dateFormat: 'YYYY-MM-DD',
              },
            },
          ],
          { session: session || undefined }
        );

        const familyTreeIdStr = newFamily._id.toString();

        // 2. Create or reactivate Admin User & Admin FamilyMembership
        let adminUser = existingAdminUser;
        if (!adminUser) {
          const [createdAdmin] = await User.create(
            [
              {
                email: cleanAdminEmail,
                passwordHash: adminPasswordHash,
                displayName: customerName,
                role: Role.ADMIN,
                familyTreeId: familyTreeIdStr,
                status: UserStatus.ACTIVE,
              },
            ],
            { session: session || undefined }
          );
          adminUser = createdAdmin;
        } else {
          adminUser.passwordHash = adminPasswordHash;
          adminUser.displayName = customerName;
          adminUser.role = Role.ADMIN;
          adminUser.familyTreeId = familyTreeIdStr;
          adminUser.status = UserStatus.ACTIVE;
          await adminUser.save({ session: session || undefined });
        }

        await FamilyMembership.findOneAndUpdate(
          { userId: adminUser._id, familyId: newFamily._id },
          {
            $set: {
              role: Role.ADMIN,
              status: 'ACTIVE',
              permissions: DEFAULT_ROLE_PERMISSIONS[Role.ADMIN],
            },
            $setOnInsert: {
              userId: adminUser._id,
              familyId: newFamily._id,
            },
          },
          { upsert: true, session: session || undefined }
        ).exec();

        // 3. Create or reactivate Shared Viewer User & Viewer FamilyMembership
        const viewerEmail = `${finalViewerCode.toLowerCase()}@familyroots.heritage`;
        let viewerUser = await User.findOne({ email: viewerEmail }).session(session || null).exec();
        if (!viewerUser) {
          const [createdViewer] = await User.create(
            [
              {
                email: viewerEmail,
                passwordHash: viewerPasswordHash,
                displayName: `${familyTreeName} Viewer`,
                role: Role.VIEWER,
                familyTreeId: familyTreeIdStr,
                status: UserStatus.ACTIVE,
              },
            ],
            { session: session || undefined }
          );
          viewerUser = createdViewer;
        } else {
          viewerUser.passwordHash = viewerPasswordHash;
          viewerUser.displayName = `${familyTreeName} Viewer`;
          viewerUser.role = Role.VIEWER;
          viewerUser.familyTreeId = familyTreeIdStr;
          viewerUser.status = UserStatus.ACTIVE;
          await viewerUser.save({ session: session || undefined });
        }

        await FamilyMembership.findOneAndUpdate(
          { userId: viewerUser._id, familyId: newFamily._id },
          {
            $set: {
              role: Role.VIEWER,
              status: 'ACTIVE',
              permissions: DEFAULT_ROLE_PERMISSIONS[Role.VIEWER],
            },
            $setOnInsert: {
              userId: viewerUser._id,
              familyId: newFamily._id,
            },
          },
          { upsert: true, session: session || undefined }
        ).exec();

        // 4. Create the CustomerTenant record in MongoDB
        return customerTenantRepository.create(
          {
            customerId: finalCustomerId,
            customerName,
            customerEmail,
            customerMobile,
            adminCode: finalAdminCode,
            adminEmail: cleanAdminEmail,
            adminPasswordHash,
            viewerLoginCode: finalViewerCode,
            viewerPasswordHash,
            familyTreeName,
            familyTreeId: newFamily._id,
          },
          session
        );
      });

      sendSuccess(
        res,
        {
          ...customerTenantRepository.toApiRecord(createdTenant),
          member_count: 0,
          memory_count: 0,
        },
        'Customer record and family tree initialized successfully',
        201
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /api/super-admin/customers/:customerId
   * Updates an existing CustomerTenant and atomically synchronizes Family, Admin User, and Viewer User in MongoDB.
   */
  async updateCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customerId = asTrimmedString(req.params.customerId).toUpperCase();
      const existing = await customerTenantRepository.findByCustomerId(customerId);
      if (!existing) {
        throw new NotFoundError(`Customer with ID ${customerId} not found`);
      }

      const cleanName = asTrimmedString(req.body.customer_name ?? req.body.customerName);
      const cleanCustomerEmail = asTrimmedString(
        req.body.customer_email ?? req.body.customerEmail
      ).toLowerCase();
      const cleanMobile = asTrimmedString(
        req.body.customer_mobile ?? req.body.customerMobile ?? existing.customerMobile
      );
      const numMatch = customerId.match(/\d+/);
      const defaultSuffix = numMatch ? numMatch[0] : '1001';
      const finalAdminCode = asTrimmedString(
        req.body.admin_code ?? req.body.adminCode ?? existing.adminCode ?? `ADM-${defaultSuffix}`
      ).toUpperCase();
      const finalViewerCode = asTrimmedString(
        req.body.viewer_login_code ??
          req.body.viewerLoginCode ??
          existing.viewerLoginCode ??
          `VIEW-${defaultSuffix}`
      ).toUpperCase();
      const cleanTreeName = asTrimmedString(req.body.family_tree_name ?? req.body.familyTreeName);
      const rawAdminPassword = asTrimmedString(req.body.admin_password ?? req.body.adminPassword);
      const rawViewerPassword = asTrimmedString(req.body.viewer_password ?? req.body.viewerPassword);

      if (!cleanName) {
        throw new ValidationError('Customer Name is required');
      }
      if (!cleanCustomerEmail) {
        throw new ValidationError('Customer Email is required');
      }
      if (!cleanTreeName) {
        throw new ValidationError('Family Tree Name is required');
      }

      const [conflictingAdminCode, conflictingViewerCode] = await Promise.all([
        customerTenantRepository.findByAdminCode(finalAdminCode),
        customerTenantRepository.findByViewerCode(finalViewerCode),
      ]);

      if (conflictingAdminCode && conflictingAdminCode.customerId !== existing.customerId) {
        throw new ConflictError(`An admin account with Admin Code ${finalAdminCode} already exists.`);
      }
      if (conflictingViewerCode && conflictingViewerCode.customerId !== existing.customerId) {
        throw new ConflictError(`A viewer account with Viewer Code ${finalViewerCode} already exists.`);
      }

      const [adminPasswordHash, viewerPasswordHash] = await Promise.all([
        rawAdminPassword ? SecurityUtils.hashPassword(rawAdminPassword) : Promise.resolve(undefined),
        rawViewerPassword ? SecurityUtils.hashPassword(rawViewerPassword) : Promise.resolve(undefined),
      ]);

      const updated = await runInTransaction(async (session) => {
        const updatedTenant = await customerTenantRepository.update(
          existing.customerId,
          {
            customerName: cleanName,
            customerEmail: cleanCustomerEmail,
            customerMobile: cleanMobile,
            adminCode: finalAdminCode,
            adminEmail: cleanCustomerEmail,
            adminPasswordHash,
            viewerLoginCode: finalViewerCode,
            viewerPasswordHash,
            familyTreeName: cleanTreeName,
          },
          session
        );

        if (!updatedTenant) {
          throw new NotFoundError(`Failed to update customer ${customerId}`);
        }

        const familyIdStr = updatedTenant.familyTreeId.toString();

        // 1. Sync Family name
        await Family.findByIdAndUpdate(
          updatedTenant.familyTreeId,
          { $set: { name: cleanTreeName } },
          { session: session || undefined }
        ).exec();

        // 2. Sync Admin User (and revoke stale refresh tokens on password/email change)
        const adminUser = await User.findOne({
          role: Role.ADMIN,
          $or: [
            { email: existing.adminEmail },
            { email: cleanCustomerEmail },
            { familyTreeId: familyIdStr },
          ],
        })
          .session(session || null)
          .exec();

        if (adminUser) {
          if (cleanCustomerEmail !== adminUser.email) {
            const emailTaken = await User.findOne({
              email: cleanCustomerEmail,
              _id: { $ne: adminUser._id },
            })
              .session(session || null)
              .exec();
            if (emailTaken) {
              throw new ConflictError(`Email ${cleanCustomerEmail} is already assigned to another user.`);
            }
          }

          adminUser.displayName = cleanName;
          adminUser.email = cleanCustomerEmail;
          if (adminPasswordHash) {
            adminUser.passwordHash = adminPasswordHash;
            adminUser.tokenVersion = (adminUser.tokenVersion || 0) + 1;
          }
          await adminUser.save({ session: session || undefined });

          if (adminPasswordHash) {
            await RefreshToken.updateMany(
              { userId: adminUser._id, revokedAt: null },
              { $set: { revokedAt: new Date() } },
              { session: session || undefined }
            ).exec();
          }
        }

        // 3. Always sync Viewer User (email, displayName, and optional passwordHash)
        const oldViewerEmail = `${existing.viewerLoginCode.toLowerCase()}@familyroots.heritage`;
        const newViewerEmail = `${finalViewerCode.toLowerCase()}@familyroots.heritage`;
        const viewerCodeChanged = existing.viewerLoginCode !== finalViewerCode;

        const viewerUser = await User.findOne({
          role: Role.VIEWER,
          $or: [
            { email: oldViewerEmail },
            { email: newViewerEmail },
            { familyTreeId: familyIdStr },
          ],
        })
          .session(session || null)
          .exec();

        if (viewerUser) {
          viewerUser.email = newViewerEmail;
          viewerUser.displayName = `${cleanTreeName} Viewer`;
          if (viewerPasswordHash) {
            viewerUser.passwordHash = viewerPasswordHash;
          }
          if (viewerPasswordHash || viewerCodeChanged) {
            viewerUser.tokenVersion = (viewerUser.tokenVersion || 0) + 1;
          }
          await viewerUser.save({ session: session || undefined });

          if (viewerPasswordHash || viewerCodeChanged) {
            await RefreshToken.updateMany(
              { userId: viewerUser._id, revokedAt: null },
              { $set: { revokedAt: new Date() } },
              { session: session || undefined }
            ).exec();
          }
        }

        return updatedTenant;
      });

      const [memberCount, memoryCount] = await Promise.all([
        FamilyMember.countDocuments({ familyId: updated.familyTreeId }).exec(),
        Memory.countDocuments({ familyId: updated.familyTreeId }).exec(),
      ]);

      sendSuccess(
        res,
        {
          ...customerTenantRepository.toApiRecord(updated),
          member_count: memberCount,
          memory_count: memoryCount,
        },
        'Customer record updated successfully'
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/super-admin/impersonate
   * Allows Master Admin to view and inspect an individual family tree.
   */
  async impersonateTree(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customerId = asTrimmedString(req.body.customerId ?? req.body.customer_id);
      const familyTreeId = asTrimmedString(req.body.familyTreeId ?? req.body.family_tree_id);

      let tenant = null;
      if (customerId) {
        tenant = await customerTenantRepository.findByCustomerId(customerId);
      } else if (familyTreeId) {
        tenant = await customerTenantRepository.findByFamilyTreeId(familyTreeId);
      }

      if (!tenant) {
        throw new NotFoundError('Customer or family tree record not found');
      }

      let family = await Family.findById(tenant.familyTreeId);
      if (!family) {
        family = await Family.create({
          _id: tenant.familyTreeId,
          name: tenant.familyTreeName || `${tenant.customerName}'s Family`,
          description: `Family tree for ${tenant.customerName}`,
          originPlace: 'Heritage Archive',
          createdBy:
            req.user?.userId && Types.ObjectId.isValid(req.user.userId)
              ? new Types.ObjectId(req.user.userId)
              : new Types.ObjectId(),
          settings: {
            defaultMemberVisibility: 'FAMILY',
            allowMemberInvitations: true,
            allowPublicProfiles: false,
            timezone: 'UTC',
            dateFormat: 'YYYY-MM-DD',
          },
        });
      }

      const activeFamilyId = family._id.toString();

      const { authService } = await import('../services/authService.ts');
      const session = await authService.createImpersonationSession({
        familyTreeId: activeFamilyId,
        adminEmail: tenant.adminEmail || tenant.customerEmail || tenant.adminCode,
        customerName: tenant.customerName,
        familyTreeName: family.name,
      });

      sendSuccess(
        res,
        {
          ...session,
          familyTreeId: activeFamilyId,
          customer: {
            ...customerTenantRepository.toApiRecord(tenant),
            family_tree_id: activeFamilyId,
          },
        },
        `Impersonation session established for ${tenant.familyTreeName}`
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * DELETE /api/super-admin/customers/:customerId
   * Atomically removes the CustomerTenant, suspends its associated Admin/Viewer accounts,
   * suspends memberships for that family, increments tokenVersion (invalidating active JWTs),
   * and revokes all refresh tokens so no orphaned active sessions remain.
   */
  async deleteCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customerId = asTrimmedString(req.params.customerId).toUpperCase();
      const existing = await customerTenantRepository.findByCustomerId(customerId);
      if (!existing) {
        throw new NotFoundError(`Customer with ID ${customerId} not found`);
      }

      const familyId = existing.familyTreeId;
      const familyIdStr = familyId.toString();
      const viewerEmail = `${existing.viewerLoginCode.toLowerCase()}@familyroots.heritage`;

      const deletionSummary = await runInTransaction(async (session) => {
        // 1. Identify all non-SUPER_ADMIN accounts belonging to this customer tenant
        const directUsers = await User.find({
          role: { $ne: Role.SUPER_ADMIN },
          $or: [
            { email: existing.adminEmail },
            { email: viewerEmail },
            { familyTreeId: familyIdStr },
          ],
        })
          .session(session || null)
          .exec();

        const memberships = await FamilyMembership.find({ familyId })
          .session(session || null)
          .exec();

        const userIdSet = new Set<string>(directUsers.map((u) => u._id.toString()));
        for (const mem of memberships) {
          userIdSet.add(mem.userId.toString());
        }

        const candidateUserIds = Array.from(userIdSet)
          .filter((id) => Types.ObjectId.isValid(id))
          .map((id) => new Types.ObjectId(id));

        // Suspend memberships tied to this family tree
        await FamilyMembership.updateMany(
          { familyId },
          { $set: { status: 'SUSPENDED' } },
          { session: session || undefined }
        ).exec();

        // Filter out SUPER_ADMIN or users who still have an active membership in another family
        const usersToDeactivate: Types.ObjectId[] = [];
        for (const uid of candidateUserIds) {
          const userDoc = await User.findById(uid).session(session || null).exec();
          if (!userDoc || userDoc.role === Role.SUPER_ADMIN) {
            continue;
          }
          const otherActiveMembership = await FamilyMembership.exists({
            userId: uid,
            familyId: { $ne: familyId },
            status: 'ACTIVE',
          })
            .session(session || null)
            .exec();
          if (!otherActiveMembership) {
            usersToDeactivate.push(uid);
          }
        }

        // 2. Suspend accounts, bump tokenVersion to invalidate existing JWTs, and revoke refresh tokens
        let revokedTokensCount = 0;
        if (usersToDeactivate.length > 0) {
          await User.updateMany(
            { _id: { $in: usersToDeactivate }, role: { $ne: Role.SUPER_ADMIN } },
            {
              $set: { status: UserStatus.SUSPENDED },
              $inc: { tokenVersion: 1 },
            },
            { session: session || undefined }
          ).exec();

          const revokeRes = await RefreshToken.updateMany(
            { userId: { $in: usersToDeactivate }, revokedAt: null },
            { $set: { revokedAt: new Date() } },
            { session: session || undefined }
          ).exec();
          revokedTokensCount = revokeRes.modifiedCount || 0;
        }

        // 3. Delete the CustomerTenant record
        const deleted = await customerTenantRepository.deleteByCustomerId(existing.customerId, session);
        if (!deleted) {
          throw new NotFoundError(`Failed to delete customer ${customerId}`);
        }

        return {
          deactivatedUsers: usersToDeactivate.length,
          revokedRefreshTokens: revokedTokensCount,
        };
      });

      sendSuccess(
        res,
        {
          customer_id: existing.customerId,
          ...deletionSummary,
        },
        'Customer deleted and associated accounts deactivated successfully'
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/super-admin/stats
   */
  async getStats(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const [totalCustomers, totalTrees, totalMembers, totalUsers] = await Promise.all([
        customerTenantRepository.count(),
        Family.countDocuments().exec(),
        FamilyMember.countDocuments().exec(),
        User.countDocuments().exec(),
      ]);

      sendSuccess(res, {
        totalCustomers,
        totalTrees,
        totalMembers,
        totalUsers,
        databaseType: 'MongoDB (Mongoose)',
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/super-admin/account
   */
  async getAccount(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const creds = await superAdminCredentialRepository.getCredentials();
      sendSuccess(res, {
        email: creds?.email || req_fallback_email(),
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /api/super-admin/account
   */
  async updateAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const email = asTrimmedString(req.body.email ?? req.body.adminEmail);
      const password = asTrimmedString(req.body.password ?? req.body.adminPassword);

      if (!email) {
        throw new ValidationError('Master Admin email is required');
      }

      const { authService } = await import('../services/authService.ts');
      const updated = await authService.updateSuperAdminAccount({
        email,
        password: password || undefined,
      });

      sendSuccess(res, updated, 'Master Admin credentials updated successfully');
    } catch (err) {
      next(err);
    }
  }
}

function req_fallback_email(): string {
  return (process.env.MASTER_ADMIN_EMAIL || 'superadmin@familyroots.heritage').trim().toLowerCase();
}

export const superAdminController = new SuperAdminController();

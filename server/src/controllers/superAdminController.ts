import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { sqlDatabase } from '../db/sqlDatabase.ts';
import { Family } from '../models/Family.ts';
import { FamilyMember } from '../models/FamilyMember.ts';
import { FamilyMembership } from '../models/FamilyMembership.ts';
import { User } from '../models/User.ts';
import { Memory } from '../models/Memory.ts';
import { SecurityUtils } from '../utils/security.ts';
import { sendSuccess } from '../utils/apiResponse.ts';
import { ValidationError, ConflictError, NotFoundError } from '../utils/errors.ts';
import { Role, DEFAULT_ROLE_PERMISSIONS, UserStatus } from '../constants/index.ts';

export class SuperAdminController {
  /**
   * GET /api/super-admin/customers
   * Returns list of all customers and assigned family trees from SQL database with live stats.
   */
  async getCustomers(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customers = sqlDatabase.getAllCustomers();

      // Enrich with live MongoDB tree stats
      const enriched = await Promise.all(
        customers.map(async (cust) => {
          let memberCount = 0;
          let memoryCount = 0;
          let activeTreeId = cust.family_tree_id;
          try {
            if (activeTreeId) {
              const treeExists = await Family.exists({ _id: activeTreeId });
              if (!treeExists && cust.family_tree_name) {
                const foundByName = await Family.findOne({ name: cust.family_tree_name });
                if (foundByName) {
                  activeTreeId = foundByName._id.toString();
                  sqlDatabase.updateCustomerFamilyTreeId(cust.customer_id, activeTreeId);
                  cust.family_tree_id = activeTreeId;
                }
              }
            }
            if (activeTreeId) {
              const [members, memories] = await Promise.all([
                FamilyMember.countDocuments({ familyId: activeTreeId }).exec(),
                Memory.countDocuments({ familyId: activeTreeId }).exec(),
              ]);
              memberCount = members;
              memoryCount = memories;
            }
          } catch {
            // Ignore stats error for resilient display
          }

          return {
            customer_id: cust.customer_id,
            customer_name: cust.customer_name,
            customer_email: cust.customer_email || cust.admin_email,
            customer_mobile: cust.customer_mobile || '',
            admin_code: cust.admin_code || (cust.customer_id.startsWith('CUST-') ? `ADM-${cust.customer_id.slice(5)}` : 'ADM-1001'),
            admin_email: cust.admin_email,
            viewer_login_code: cust.viewer_login_code,
            family_tree_name: cust.family_tree_name,
            family_tree_id: cust.family_tree_id,
            created_time: cust.created_time,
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
   * Inserts record into SQL database, establishes a dedicated family tree,
   * and creates Admin and Shared Viewer accounts with dedicated Admin Code and Customer Email.
   */
  async createCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customer_name = req.body.customer_name || req.body.customerName;
      const customer_email = req.body.customer_email || req.body.customerEmail;
      const customer_mobile = req.body.customer_mobile || req.body.customerMobile;
      const admin_code = req.body.admin_code || req.body.adminCode;
      const admin_email = req.body.admin_email || req.body.adminEmail;
      const admin_password = req.body.admin_password || req.body.adminPassword;
      const family_tree_name = req.body.family_tree_name || req.body.familyTreeName;
      const customer_id = req.body.customer_id || req.body.customerId;
      const viewer_login_code = req.body.viewer_login_code || req.body.viewerLoginCode;
      const viewer_password = req.body.viewer_password || req.body.viewerPassword;

      if (!customer_name || !customer_name.trim()) {
        throw new ValidationError('Customer Name is required');
      }
      if (!customer_email || !customer_email.trim()) {
        throw new ValidationError('Customer Email is required');
      }
      if (!customer_mobile || !String(customer_mobile).trim()) {
        throw new ValidationError('Customer Mobile Number is required');
      }
      if (!family_tree_name || !family_tree_name.trim()) {
        throw new ValidationError('Family Tree Name is required');
      }

      // Generate or validate customer_id, admin_code, and viewer_login_code
      const finalCustomerId = (customer_id && customer_id.trim()) || sqlDatabase.getNextCustomerId();
      const numMatch = finalCustomerId.match(/\d+/);
      const defaultSuffix = numMatch ? numMatch[0] : '1001';

      const finalAdminCode = (admin_code && admin_code.trim().toUpperCase()) ||
        `ADM-${defaultSuffix}`;
      const finalViewerCode = (viewer_login_code && viewer_login_code.trim().toUpperCase()) ||
        `VIEW-${defaultSuffix}`;

      const cleanCustomerEmail = customer_email.toLowerCase().trim();
      const cleanAdminEmail = (admin_email && admin_email.trim().toLowerCase()) || cleanCustomerEmail;

      const existingByCode = sqlDatabase.getCustomerByAdminCodeOrEmail(finalAdminCode);
      if (existingByCode) {
        throw new ConflictError(`An admin account with Admin Code ${finalAdminCode} already exists.`);
      }

      if (!admin_password || !String(admin_password).trim()) {
        throw new ValidationError('Admin Password is required');
      }
      if (!viewer_password || !String(viewer_password).trim()) {
        throw new ValidationError('Viewer Password is required');
      }

      const rawAdminPassword = String(admin_password).trim();
      const adminPasswordHash = await SecurityUtils.hashPassword(rawAdminPassword);

      // 1. Establish the dedicated family tree in MongoDB
      const newFamily = await Family.create({
        name: family_tree_name.trim(),
        description: `Family tree established for ${customer_name.trim()}`,
        originPlace: '',
        motto: 'Heritage & Legacy',
        createdBy: (req as any).user?.userId || new Types.ObjectId(),
        settings: {
          defaultMemberVisibility: 'FAMILY',
          allowMemberInvitations: true,
          allowPublicProfiles: false,
          timezone: 'UTC',
          dateFormat: 'YYYY-MM-DD',
        },
      });

      const familyTreeId = newFamily._id.toString();

      // 2. Create or sync Admin User in MongoDB
      let adminUser = await User.findOne({ email: cleanAdminEmail });
      if (!adminUser) {
        adminUser = await User.create({
          email: cleanAdminEmail,
          passwordHash: adminPasswordHash,
          displayName: customer_name.trim(),
          role: Role.ADMIN,
          familyTreeId,
          status: UserStatus.ACTIVE,
        });
      } else {
        adminUser.passwordHash = adminPasswordHash;
        adminUser.displayName = customer_name.trim();
        adminUser.role = Role.ADMIN;
        adminUser.familyTreeId = familyTreeId;
        await adminUser.save();
      }

      // Admin Membership
      const existingAdminMem = await FamilyMembership.findOne({
        userId: adminUser._id,
        familyId: newFamily._id,
      });
      if (!existingAdminMem) {
        await FamilyMembership.create({
          userId: adminUser._id,
          familyId: newFamily._id,
          role: Role.ADMIN,
          status: 'ACTIVE',
          permissions: DEFAULT_ROLE_PERMISSIONS[Role.ADMIN],
        });
      }

      // 3. Create or sync Shared Viewer account for this tree
      const viewerEmail = `${finalViewerCode.toLowerCase()}@familyroots.heritage`;
      const rawViewerPassword = String(viewer_password).trim();
      const viewerPasswordHash = await SecurityUtils.hashPassword(rawViewerPassword);
      let viewerUser = await User.findOne({ email: viewerEmail });
      if (!viewerUser) {
        viewerUser = await User.create({
          email: viewerEmail,
          passwordHash: viewerPasswordHash,
          displayName: `${family_tree_name.trim()} Viewer`,
          role: Role.VIEWER,
          familyTreeId,
          status: UserStatus.ACTIVE,
        });
      } else {
        viewerUser.passwordHash = viewerPasswordHash;
        viewerUser.role = Role.VIEWER;
        viewerUser.familyTreeId = familyTreeId;
        await viewerUser.save();
      }

      // Viewer Membership
      const existingViewerMem = await FamilyMembership.findOne({
        userId: viewerUser._id,
        familyId: newFamily._id,
      });
      if (!existingViewerMem) {
        await FamilyMembership.create({
          userId: viewerUser._id,
          familyId: newFamily._id,
          role: Role.VIEWER,
          status: 'ACTIVE',
          permissions: DEFAULT_ROLE_PERMISSIONS[Role.VIEWER],
        });
      }

      // 4. Save into SQLite SQL database
      const createdRecord = sqlDatabase.createCustomer({
        customer_id: finalCustomerId,
        customer_name: customer_name.trim(),
        customer_email: cleanCustomerEmail,
        customer_mobile: String(customer_mobile).trim(),
        admin_code: finalAdminCode,
        admin_email: cleanAdminEmail,
        admin_password_hash: adminPasswordHash,
        viewer_login_code: finalViewerCode,
        viewer_password_hash: viewerPasswordHash,
        family_tree_name: family_tree_name.trim(),
        family_tree_id: familyTreeId,
      });

      sendSuccess(
        res,
        {
          ...createdRecord,
          member_count: 0,
          memory_count: 0,
        },
        'Customer record and family tree initialized successfully in SQL database',
        201
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /api/super-admin/customers/:customerId
   * Updates an existing customer record in SQLite and syncs Family / User records in MongoDB.
   */
  async updateCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { customerId } = req.params;
      const existing = sqlDatabase.getCustomerById(customerId);
      if (!existing) {
        throw new NotFoundError(`Customer with ID ${customerId} not found`);
      }

      const customer_name = req.body.customer_name || req.body.customerName;
      const customer_email = req.body.customer_email || req.body.customerEmail;
      const customer_mobile = req.body.customer_mobile ?? req.body.customerMobile ?? existing.customer_mobile ?? '';
      const admin_code = req.body.admin_code || req.body.adminCode || existing.admin_code;
      const admin_password = req.body.admin_password || req.body.adminPassword;
      const viewer_login_code = req.body.viewer_login_code || req.body.viewerLoginCode || existing.viewer_login_code;
      const viewer_password = req.body.viewer_password || req.body.viewerPassword;
      const family_tree_name = req.body.family_tree_name || req.body.familyTreeName;

      if (!customer_name || !String(customer_name).trim()) {
        throw new ValidationError('Customer Name is required');
      }
      if (!customer_email || !String(customer_email).trim()) {
        throw new ValidationError('Customer Email is required');
      }
      if (!family_tree_name || !String(family_tree_name).trim()) {
        throw new ValidationError('Family Tree Name is required');
      }

      const cleanCustomerEmail = String(customer_email).toLowerCase().trim();
      const numMatch = customerId.match(/\d+/);
      const defaultSuffix = numMatch ? numMatch[0] : '1001';
      const finalAdminCode = String(admin_code || `ADM-${defaultSuffix}`).trim().toUpperCase();
      const finalViewerCode = String(viewer_login_code || `VIEW-${defaultSuffix}`).trim().toUpperCase();
      const cleanTreeName = String(family_tree_name).trim();
      const cleanName = String(customer_name).trim();
      const cleanMobile = String(customer_mobile || '').trim();

      const conflictingCode = sqlDatabase.getCustomerByAdminCode(finalAdminCode);
      if (conflictingCode && conflictingCode.customer_id !== customerId) {
        throw new ConflictError(`An admin account with Admin Code ${finalAdminCode} already exists.`);
      }

      const adminPasswordHash =
        admin_password && String(admin_password).trim()
          ? await SecurityUtils.hashPassword(String(admin_password).trim())
          : undefined;

      const viewerPasswordHash =
        viewer_password && String(viewer_password).trim()
          ? await SecurityUtils.hashPassword(String(viewer_password).trim())
          : undefined;

      const updated = sqlDatabase.updateCustomer(customerId, {
        customer_name: cleanName,
        customer_email: cleanCustomerEmail,
        customer_mobile: cleanMobile,
        admin_code: finalAdminCode,
        admin_email: cleanCustomerEmail,
        admin_password_hash: adminPasswordHash,
        viewer_login_code: finalViewerCode,
        viewer_password_hash: viewerPasswordHash,
        family_tree_name: cleanTreeName,
      });

      if (!updated) {
        throw new NotFoundError(`Failed to update customer ${customerId}`);
      }

      // Sync MongoDB Family & User records cleanly
      let memberCount = 0;
      let memoryCount = 0;
      try {
        if (updated.family_tree_id) {
          await Family.findByIdAndUpdate(updated.family_tree_id, { name: cleanTreeName }).exec();
          const [members, memories] = await Promise.all([
            FamilyMember.countDocuments({ familyId: updated.family_tree_id }).exec(),
            Memory.countDocuments({ familyId: updated.family_tree_id }).exec(),
          ]);
          memberCount = members;
          memoryCount = memories;
        }

        const adminUser = await User.findOne({
          $or: [
            { email: existing.admin_email },
            { email: cleanCustomerEmail },
            ...(updated.family_tree_id ? [{ familyTreeId: updated.family_tree_id, role: Role.ADMIN }] : []),
          ],
        }).exec();
        if (adminUser) {
          adminUser.displayName = cleanName;
          adminUser.email = cleanCustomerEmail;
          if (adminPasswordHash) {
            adminUser.passwordHash = adminPasswordHash;
          }
          await adminUser.save();
        }

        if (viewerPasswordHash && updated.family_tree_id) {
          const viewerUser = await User.findOne({
            $or: [
              { email: `${existing.viewer_login_code.toLowerCase()}@familyroots.heritage` },
              { email: `${finalViewerCode.toLowerCase()}@familyroots.heritage` },
              { familyTreeId: updated.family_tree_id, role: Role.VIEWER },
            ],
          }).exec();
          if (viewerUser) {
            viewerUser.email = `${finalViewerCode.toLowerCase()}@familyroots.heritage`;
            viewerUser.displayName = `${cleanTreeName} Viewer`;
            viewerUser.passwordHash = viewerPasswordHash;
            await viewerUser.save();
          }
        }
      } catch {
        // Non-blocking Mongo sync fallback
      }

      sendSuccess(
        res,
        {
          customer_id: updated.customer_id,
          customer_name: updated.customer_name,
          customer_email: updated.customer_email || updated.admin_email,
          customer_mobile: updated.customer_mobile || '',
          admin_code: updated.admin_code,
          admin_email: updated.admin_email,
          viewer_login_code: updated.viewer_login_code,
          family_tree_name: updated.family_tree_name,
          family_tree_id: updated.family_tree_id,
          created_time: updated.created_time,
          member_count: memberCount,
          memory_count: memoryCount,
        },
        'Customer record updated successfully in SQL database'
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
      const customerId = req.body.customerId || req.body.customer_id;
      const familyTreeId = req.body.familyTreeId || req.body.family_tree_id;

      let customer = null;
      if (customerId) {
        customer = sqlDatabase.getCustomerById(customerId);
      } else if (familyTreeId) {
        customer = sqlDatabase.getCustomerByFamilyTreeId(familyTreeId);
      }

      if (!customer) {
        throw new NotFoundError('Customer or family tree record not found in SQL database');
      }

      let family = customer.family_tree_id ? await Family.findById(customer.family_tree_id) : null;
      if (!family && customer.family_tree_name) {
        family = await Family.findOne({ name: customer.family_tree_name });
        if (family) {
          sqlDatabase.updateCustomerFamilyTreeId(customer.customer_id, family._id.toString());
          customer.family_tree_id = family._id.toString();
        }
      }

      if (!family) {
        const { Types } = await import('mongoose');
        const targetId = Types.ObjectId.isValid(customer.family_tree_id)
          ? new Types.ObjectId(customer.family_tree_id)
          : new Types.ObjectId();

        family = await Family.create({
          _id: targetId,
          name: customer.family_tree_name || `${customer.customer_name}'s Family`,
          description: `Family tree for ${customer.customer_name}`,
          originPlace: 'Heritage Archive',
          settings: {
            defaultMemberVisibility: 'FAMILY',
            allowMemberInvitations: true,
            allowPublicProfiles: false,
            timezone: 'UTC',
            dateFormat: 'YYYY-MM-DD',
          },
        });

        if (customer.family_tree_id !== targetId.toString()) {
          sqlDatabase.updateCustomerFamilyTreeId(customer.customer_id, targetId.toString());
          customer.family_tree_id = targetId.toString();
        }
      }

      const activeFamilyId = family._id.toString();

      const { authService } = await import('../services/authService.ts');
      const session = await authService.createImpersonationSession({
        familyTreeId: activeFamilyId,
        adminEmail: customer.admin_email || customer.customer_email || customer.admin_code,
        customerName: customer.customer_name,
        familyTreeName: family.name,
      });

      sendSuccess(
        res,
        {
          ...session,
          familyTreeId: activeFamilyId,
          customer: {
            ...customer,
            family_tree_id: activeFamilyId,
          },
        },
        `Impersonation session established for ${customer.family_tree_name}`
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * DELETE /api/super-admin/customers/:customerId
   */
  async deleteCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { customerId } = req.params;
      const existing = sqlDatabase.getCustomerById(customerId);
      if (!existing) {
        throw new NotFoundError(`Customer with ID ${customerId} not found`);
      }

      const deleted = sqlDatabase.deleteCustomer(customerId);
      if (!deleted) {
        throw new NotFoundError('Failed to delete customer from SQL database');
      }

      sendSuccess(res, { customer_id: customerId }, 'Customer deleted from SQL database successfully');
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/super-admin/stats
   */
  async getStats(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customers = sqlDatabase.getAllCustomers();
      const totalTrees = await Family.countDocuments().exec();
      const totalMembers = await FamilyMember.countDocuments().exec();
      const totalUsers = await User.countDocuments().exec();

      sendSuccess(res, {
        totalCustomers: customers.length,
        totalTrees,
        totalMembers,
        totalUsers,
        databaseType: 'SQLite (better-sqlite3)',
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
      const creds = sqlDatabase.getSuperAdminCredentials();
      sendSuccess(res, {
        email: creds.email,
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
      const email = req.body.email || req.body.adminEmail;
      const password = req.body.password || req.body.adminPassword;

      if (!email || !email.trim()) {
        throw new ValidationError('Master Admin email is required');
      }

      const { authService } = await import('../services/authService.ts');
      const updated = await authService.updateSuperAdminAccount({
        email: email.trim(),
        password: password ? password.trim() : undefined,
      });

      sendSuccess(res, updated, 'Master Admin credentials updated successfully');
    } catch (err) {
      next(err);
    }
  }
}

export const superAdminController = new SuperAdminController();

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import mongoose, { Types } from 'mongoose';
import { database } from '../config/database.ts';
import {
  SuperAdminCredential,
  SUPER_ADMIN_SINGLETON_KEY,
} from '../models/SuperAdminCredential.ts';
import { CustomerTenant } from '../models/CustomerTenant.ts';
import { Family } from '../models/Family.ts';
import { User } from '../models/User.ts';
import { FamilyMembership } from '../models/FamilyMembership.ts';
import {
  sequenceCounterRepository,
  CUSTOMER_ID_SEQUENCE_KEY,
  DEFAULT_CUSTOMER_SEQUENCE_BASE,
} from '../repositories/sequenceCounterRepository.ts';
import { Role, UserStatus, DEFAULT_ROLE_PERMISSIONS } from '../constants/index.ts';
import { runInTransaction } from '../utils/transaction.ts';

interface SqliteSuperAdminRow {
  id: number;
  email: string;
  password_hash: string;
  updated_at?: string;
}

interface SqliteCustomerRow {
  customer_id: string;
  customer_name: string;
  customer_email?: string;
  customer_mobile?: string;
  admin_code?: string;
  admin_email: string;
  admin_password_hash: string;
  viewer_login_code: string;
  viewer_password_hash?: string;
  family_tree_name: string;
  family_tree_id: string;
  created_time?: string;
}

export interface MigratedCustomerSummary {
  customerId: string;
  adminCode: string;
  viewerLoginCode: string;
  familyTreeId: string;
  status: 'MIGRATED' | 'UPDATED' | 'FAILED';
  notes?: string;
}

export interface SqliteToMongoMigrationReport {
  sqlitePath: string;
  executedAt: string;
  sourceCounts: {
    superAdminCredentials: number;
    customers: number;
  };
  destinationCounts: {
    superAdminCredentials: number;
    customerTenants: number;
    families: number;
    adminUsers: number;
    viewerUsers: number;
    memberships: number;
  };
  sequenceCounter: {
    id: string;
    seq: number;
    nextCustomerId: string;
  };
  migratedCustomers: MigratedCustomerSummary[];
  warnings: string[];
  errors: string[];
}

export interface MigrateOptions {
  sqlitePath?: string;
  useExistingConnection?: boolean;
}

function parseDateSafe(raw?: string): Date {
  if (!raw) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * One-time, idempotent, read-only SQLite -> MongoDB migration utility.
 * - Opens SQLite strictly in readonly mode (never modifies or deletes the original file).
 * - Preserves bcrypt password hashes verbatim without re-hashing.
 * - Preserves customerId, adminCode, viewerLoginCode, emails, mobile numbers, and familyTreeId.
 * - Synchronizes MongoDB Family, User, and FamilyMembership records without duplicates.
 * - Initializes SequenceCounter from the highest existing CUST-<N> record.
 */
export async function migrateSqliteToMongo(
  options: MigrateOptions = {}
): Promise<SqliteToMongoMigrationReport> {
  const sqlitePath = options.sqlitePath || path.join(process.cwd(), 'data', 'superadmin.sqlite');

  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite source database not found at path: ${sqlitePath}`);
  }

  let connectedByScript = false;
  if (!options.useExistingConnection || mongoose.connection.readyState !== 1) {
    const connected = await database.connect();
    if (!connected) {
      throw new Error('Failed to connect to MongoDB for migration');
    }
    connectedByScript = !options.useExistingConnection;
  }

  // Ensure unique indexes exist before upserting
  await Promise.all([
    SuperAdminCredential.syncIndexes(),
    CustomerTenant.syncIndexes(),
    User.syncIndexes(),
    FamilyMembership.syncIndexes(),
  ]);

  // Open SQLite strictly read-only so the original database is never modified
  const sqliteDb = new Database(sqlitePath, { readonly: true, fileMustExist: true });

  const warnings: string[] = [];
  const errors: string[] = [];
  const migratedCustomers: MigratedCustomerSummary[] = [];

  try {
    const superAdminRows = sqliteDb
      .prepare('SELECT id, email, password_hash, updated_at FROM super_admin_credentials')
      .all() as SqliteSuperAdminRow[];

    const customerRows = sqliteDb
      .prepare('SELECT * FROM customers_family_trees ORDER BY created_time ASC')
      .all() as SqliteCustomerRow[];

    // 1. Migrate Master Admin credential record + sync SUPER_ADMIN User
    let masterAdminUserId: Types.ObjectId | null = null;
    if (superAdminRows.length === 0) {
      warnings.push('No super_admin_credentials rows found in SQLite.');
    } else {
      if (superAdminRows.length > 1) {
        warnings.push(
          `Found ${superAdminRows.length} rows in super_admin_credentials; migrating row id=1.`
        );
      }
      const sourceSuper = superAdminRows.find((r) => r.id === 1) || superAdminRows[0];
      const normalizedEmail = (sourceSuper.email || '').trim().toLowerCase();
      const preservedHash = (sourceSuper.password_hash || '').trim();

      if (!normalizedEmail || !preservedHash) {
        errors.push('Master Admin SQLite row is missing email or password_hash.');
      } else {
        await runInTransaction(async (session) => {
          const updatedAt = parseDateSafe(sourceSuper.updated_at);

          await SuperAdminCredential.findOneAndUpdate(
            { singletonKey: SUPER_ADMIN_SINGLETON_KEY },
            {
              $set: {
                email: normalizedEmail,
                passwordHash: preservedHash,
                updatedAt,
              },
              $setOnInsert: {
                singletonKey: SUPER_ADMIN_SINGLETON_KEY,
              },
            },
            { upsert: true, returnDocument: 'after', session: session || undefined }
          ).exec();

          // Sync MongoDB SUPER_ADMIN User without creating duplicates
          let superUser =
            (await User.findOne({ email: normalizedEmail }).session(session || null).exec()) ||
            (await User.findOne({ role: Role.SUPER_ADMIN }).session(session || null).exec());

          if (superUser) {
            superUser.email = normalizedEmail;
            superUser.passwordHash = preservedHash;
            superUser.role = Role.SUPER_ADMIN;
            superUser.status = UserStatus.ACTIVE;
            await superUser.save({ session: session || undefined });
          } else {
            const [createdSuper] = await User.create(
              [
                {
                  email: normalizedEmail,
                  passwordHash: preservedHash,
                  displayName: 'Platform Master Admin',
                  role: Role.SUPER_ADMIN,
                  status: UserStatus.ACTIVE,
                },
              ],
              { session: session || undefined }
            );
            superUser = createdSuper;
          }

          masterAdminUserId = superUser._id;
        });
      }
    }

    // 2. Pre-check SQLite source records for duplicate codes/IDs
    const seenCustomerIds = new Set<string>();
    const seenAdminCodes = new Set<string>();
    const seenViewerCodes = new Set<string>();
    const seenFamilyIds = new Set<string>();

    // 3. Migrate every customer record idempotently
    for (const row of customerRows) {
      const customerId = (row.customer_id || '').trim().toUpperCase();
      const numMatch = customerId.match(/\d+/);
      const fallbackSuffix = numMatch ? numMatch[0] : '1001';
      const adminCode = ((row.admin_code || '').trim() || `ADM-${fallbackSuffix}`).toUpperCase();
      const viewerLoginCode = ((row.viewer_login_code || '').trim() || `VIEW-${fallbackSuffix}`).toUpperCase();
      const adminEmail = (row.admin_email || `${adminCode.toLowerCase()}@familyroots.heritage`)
        .trim()
        .toLowerCase();
      const customerEmail = (row.customer_email || '').trim().toLowerCase() || adminEmail;
      const customerMobile = (row.customer_mobile || '').trim();
      const customerName = (row.customer_name || 'Customer').trim();
      const familyTreeName = (row.family_tree_name || `${customerName}'s Family`).trim();
      const adminPasswordHash = (row.admin_password_hash || '').trim();
      const viewerPasswordHash = (row.viewer_password_hash || '').trim();
      const createdTime = parseDateSafe(row.created_time);

      if (!row.customer_email || !row.customer_email.trim()) {
        warnings.push(
          `Customer ${customerId} had empty customer_email in SQLite; populated from admin_email (${adminEmail}).`
        );
      }

      if (seenCustomerIds.has(customerId)) {
        const msg = `Duplicate customer_id in SQLite source: ${customerId}`;
        errors.push(msg);
        migratedCustomers.push({
          customerId,
          adminCode,
          viewerLoginCode,
          familyTreeId: row.family_tree_id || '',
          status: 'FAILED',
          notes: msg,
        });
        continue;
      }
      if (seenAdminCodes.has(adminCode)) {
        const msg = `Duplicate admin_code in SQLite source for ${customerId}: ${adminCode}`;
        errors.push(msg);
        migratedCustomers.push({
          customerId,
          adminCode,
          viewerLoginCode,
          familyTreeId: row.family_tree_id || '',
          status: 'FAILED',
          notes: msg,
        });
        continue;
      }
      if (seenViewerCodes.has(viewerLoginCode)) {
        const msg = `Duplicate viewer_login_code in SQLite source for ${customerId}: ${viewerLoginCode}`;
        errors.push(msg);
        migratedCustomers.push({
          customerId,
          adminCode,
          viewerLoginCode,
          familyTreeId: row.family_tree_id || '',
          status: 'FAILED',
          notes: msg,
        });
        continue;
      }

      seenCustomerIds.add(customerId);
      seenAdminCodes.add(adminCode);
      seenViewerCodes.add(viewerLoginCode);

      try {
        const existingTenant = await CustomerTenant.findOne({ customerId }).exec();
        const isUpdate = Boolean(existingTenant);

        let resolvedFamilyObjectId: Types.ObjectId | null = null;
        await runInTransaction(async (session) => {
          // Resolve or create the Family document preserving the exact ObjectId from SQLite
          let family = null;
          if (row.family_tree_id && Types.ObjectId.isValid(row.family_tree_id)) {
            family = await Family.findById(row.family_tree_id).session(session || null).exec();
          }

          if (!family && existingTenant?.familyTreeId) {
            family = await Family.findById(existingTenant.familyTreeId).session(session || null).exec();
          }

          if (!family) {
            let candidateFamilyId =
              row.family_tree_id && Types.ObjectId.isValid(row.family_tree_id)
                ? new Types.ObjectId(row.family_tree_id)
                : new Types.ObjectId();

            if (seenFamilyIds.has(candidateFamilyId.toString())) {
              warnings.push(
                `Duplicate family_tree_id in SQLite for ${customerId}; allocated a dedicated Family ObjectId.`
              );
              candidateFamilyId = new Types.ObjectId();
            }

            const [createdFamily] = await Family.create(
              [
                {
                  _id: candidateFamilyId,
                  name: familyTreeName,
                  description: `Heritage family tree for ${customerName}`,
                  originPlace: 'Heritage Archive',
                  motto: 'Roots in the Earth, Branches to the Sky',
                  createdBy: masterAdminUserId || new Types.ObjectId(),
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
            family = createdFamily;
          }

          resolvedFamilyObjectId = family._id;
          seenFamilyIds.add(family._id.toString());

          // Upsert CustomerTenant idempotently preserving exact password hashes
          await CustomerTenant.findOneAndUpdate(
            { customerId },
            {
              $set: {
                customerName,
                customerEmail,
                customerMobile,
                adminCode,
                adminEmail,
                adminPasswordHash,
                viewerLoginCode,
                viewerPasswordHash,
                familyTreeName,
                familyTreeId: family._id,
                createdTime,
              },
              $setOnInsert: {
                customerId,
              },
            },
            { upsert: true, returnDocument: 'after', runValidators: true, session: session || undefined }
          ).exec();

          // Sync Admin User & FamilyMembership without duplicates
          let adminUser = await User.findOne({ email: adminEmail }).session(session || null).exec();
          if (!adminUser) {
            const [createdAdmin] = await User.create(
              [
                {
                  email: adminEmail,
                  passwordHash: adminPasswordHash,
                  displayName: customerName,
                  role: Role.ADMIN,
                  familyTreeId: family._id.toString(),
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
            adminUser.familyTreeId = family._id.toString();
            adminUser.status = UserStatus.ACTIVE;
            await adminUser.save({ session: session || undefined });
          }

          await FamilyMembership.findOneAndUpdate(
            { userId: adminUser._id, familyId: family._id },
            {
              $set: {
                role: Role.ADMIN,
                status: 'ACTIVE',
                permissions: DEFAULT_ROLE_PERMISSIONS[Role.ADMIN],
              },
              $setOnInsert: {
                userId: adminUser._id,
                familyId: family._id,
              },
            },
            { upsert: true, session: session || undefined }
          ).exec();

          // Sync Shared Viewer User & FamilyMembership without duplicates
          const viewerEmail = `${viewerLoginCode.toLowerCase()}@familyroots.heritage`;
          let viewerUser = await User.findOne({ email: viewerEmail }).session(session || null).exec();
          if (!viewerUser) {
            const [createdViewer] = await User.create(
              [
                {
                  email: viewerEmail,
                  passwordHash: viewerPasswordHash || adminPasswordHash,
                  displayName: `${familyTreeName} Viewer`,
                  role: Role.VIEWER,
                  familyTreeId: family._id.toString(),
                  status: UserStatus.ACTIVE,
                },
              ],
              { session: session || undefined }
            );
            viewerUser = createdViewer;
          } else {
            if (viewerPasswordHash) {
              viewerUser.passwordHash = viewerPasswordHash;
            }
            viewerUser.displayName = `${familyTreeName} Viewer`;
            viewerUser.role = Role.VIEWER;
            viewerUser.familyTreeId = family._id.toString();
            viewerUser.status = UserStatus.ACTIVE;
            await viewerUser.save({ session: session || undefined });
          }

          await FamilyMembership.findOneAndUpdate(
            { userId: viewerUser._id, familyId: family._id },
            {
              $set: {
                role: Role.VIEWER,
                status: 'ACTIVE',
                permissions: DEFAULT_ROLE_PERMISSIONS[Role.VIEWER],
              },
              $setOnInsert: {
                userId: viewerUser._id,
                familyId: family._id,
              },
            },
            { upsert: true, session: session || undefined }
          ).exec();
        });

        migratedCustomers.push({
          customerId,
          adminCode,
          viewerLoginCode,
          familyTreeId: resolvedFamilyObjectId ? (resolvedFamilyObjectId as Types.ObjectId).toString() : '',
          status: isUpdate ? 'UPDATED' : 'MIGRATED',
        });
      } catch (rowErr) {
        const errMsg = rowErr instanceof Error ? rowErr.message : String(rowErr);
        errors.push(`Failed migrating customer ${customerId}: ${errMsg}`);
        migratedCustomers.push({
          customerId,
          adminCode,
          viewerLoginCode,
          familyTreeId: row.family_tree_id || '',
          status: 'FAILED',
          notes: errMsg,
        });
      }
    }

    // 4. Initialize SequenceCounter from highest existing customer ID
    const seqValue = await sequenceCounterRepository.syncFromExistingTenants();

    // 5. Collect destination counts
    const [
      destSuperAdmins,
      destTenants,
      destFamilies,
      destAdminUsers,
      destViewerUsers,
      destMemberships,
    ] = await Promise.all([
      SuperAdminCredential.countDocuments().exec(),
      CustomerTenant.countDocuments().exec(),
      Family.countDocuments().exec(),
      User.countDocuments({ role: Role.ADMIN }).exec(),
      User.countDocuments({ role: Role.VIEWER }).exec(),
      FamilyMembership.countDocuments().exec(),
    ]);

    return {
      sqlitePath,
      executedAt: new Date().toISOString(),
      sourceCounts: {
        superAdminCredentials: superAdminRows.length,
        customers: customerRows.length,
      },
      destinationCounts: {
        superAdminCredentials: destSuperAdmins,
        customerTenants: destTenants,
        families: destFamilies,
        adminUsers: destAdminUsers,
        viewerUsers: destViewerUsers,
        memberships: destMemberships,
      },
      sequenceCounter: {
        id: CUSTOMER_ID_SEQUENCE_KEY,
        seq: Math.max(seqValue, DEFAULT_CUSTOMER_SEQUENCE_BASE),
        nextCustomerId: `CUST-${Math.max(seqValue, DEFAULT_CUSTOMER_SEQUENCE_BASE) + 1}`,
      },
      migratedCustomers,
      warnings,
      errors,
    };
  } finally {
    sqliteDb.close();
    if (connectedByScript) {
      await database.disconnect();
    }
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].includes('migrateSqliteToMongo');

if (isDirectExecution) {
  const customPathArg = process.argv.find((arg) => arg.startsWith('--sqlite='));
  const sqlitePath = customPathArg ? customPathArg.slice('--sqlite='.length) : undefined;

  migrateSqliteToMongo({ sqlitePath })
    .then((report) => {
      console.log('=== SQLite to MongoDB Migration Report ===');
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.errors.length > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error('Migration failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

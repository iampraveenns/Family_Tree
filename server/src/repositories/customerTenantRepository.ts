import { ClientSession, Types } from 'mongoose';
import { CustomerTenant, ICustomerTenant } from '../models/CustomerTenant.ts';
import { ConflictError } from '../utils/errors.ts';
import { ErrorCode } from '../constants/index.ts';

export interface CustomerTenantApiRecord {
  customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_mobile: string;
  admin_code: string;
  admin_email: string;
  viewer_login_code: string;
  family_tree_name: string;
  family_tree_id: string;
  created_time: string;
}

function normalizeString(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function mapMongoDuplicateError(err: unknown): never {
  if (err && typeof err === 'object' && (err as { code?: number }).code === 11000) {
    const keyPattern = (err as { keyPattern?: Record<string, unknown> }).keyPattern || {};
    const field = Object.keys(keyPattern)[0];
    if (field === 'customerId') {
      throw new ConflictError('A customer with this Customer ID already exists.', ErrorCode.DUPLICATE_ENTITY);
    }
    if (field === 'adminCode') {
      throw new ConflictError('An admin account with this Admin Code already exists.', ErrorCode.DUPLICATE_ENTITY);
    }
    if (field === 'viewerLoginCode') {
      throw new ConflictError('A viewer account with this Viewer Login Code already exists.', ErrorCode.DUPLICATE_ENTITY);
    }
    if (field === 'familyTreeId') {
      throw new ConflictError('This Family Tree ID is already assigned to another customer.', ErrorCode.DUPLICATE_ENTITY);
    }
    throw new ConflictError('Duplicate customer tenant record detected.', ErrorCode.DUPLICATE_ENTITY);
  }
  throw err;
}

export class CustomerTenantRepository {
  toApiRecord(tenant: ICustomerTenant): CustomerTenantApiRecord {
    return {
      customer_id: tenant.customerId,
      customer_name: tenant.customerName,
      customer_email: tenant.customerEmail || tenant.adminEmail,
      customer_mobile: tenant.customerMobile || '',
      admin_code: tenant.adminCode,
      admin_email: tenant.adminEmail,
      viewer_login_code: tenant.viewerLoginCode,
      family_tree_name: tenant.familyTreeName,
      family_tree_id: tenant.familyTreeId.toString(),
      created_time: tenant.createdTime ? tenant.createdTime.toISOString() : tenant.createdAt.toISOString(),
    };
  }

  async findAll(session?: ClientSession | null): Promise<ICustomerTenant[]> {
    const query = CustomerTenant.find({}).sort({ createdTime: -1 });
    if (session) query.session(session);
    return query.exec();
  }

  async count(): Promise<number> {
    return CustomerTenant.countDocuments({}).exec();
  }

  async findByCustomerId(customerId: string, session?: ClientSession | null): Promise<ICustomerTenant | null> {
    const clean = normalizeString(customerId).toUpperCase();
    if (!clean) return null;
    const query = CustomerTenant.findOne({ customerId: clean });
    if (session) query.session(session);
    return query.exec();
  }

  async findByAdminCode(adminCode: string, session?: ClientSession | null): Promise<ICustomerTenant | null> {
    const clean = normalizeString(adminCode).toUpperCase();
    if (!clean) return null;
    const query = CustomerTenant.findOne({ adminCode: clean });
    if (session) query.session(session);
    return query.exec();
  }

  async findByViewerCode(viewerLoginCode: string, session?: ClientSession | null): Promise<ICustomerTenant | null> {
    const clean = normalizeString(viewerLoginCode).toUpperCase();
    if (!clean) return null;
    const query = CustomerTenant.findOne({ viewerLoginCode: clean });
    if (session) query.session(session);
    return query.exec();
  }

  async findByAdminCodeOrEmail(identifier: string, session?: ClientSession | null): Promise<ICustomerTenant | null> {
    const raw = normalizeString(identifier);
    if (!raw) return null;
    const upper = raw.toUpperCase();
    const lower = raw.toLowerCase();
    const query = CustomerTenant.findOne({
      $or: [{ adminCode: upper }, { adminEmail: lower }, { customerEmail: lower }],
    });
    if (session) query.session(session);
    return query.exec();
  }

  async findByFamilyTreeId(
    familyTreeId: string | Types.ObjectId,
    session?: ClientSession | null
  ): Promise<ICustomerTenant | null> {
    const idStr = typeof familyTreeId === 'string' ? familyTreeId.trim() : familyTreeId?.toString();
    if (!idStr || !Types.ObjectId.isValid(idStr)) return null;
    const query = CustomerTenant.findOne({ familyTreeId: new Types.ObjectId(idStr) });
    if (session) query.session(session);
    return query.exec();
  }

  async create(
    data: {
      customerId: string;
      customerName: string;
      customerEmail?: string;
      customerMobile?: string;
      adminCode: string;
      adminEmail?: string;
      adminPasswordHash: string;
      viewerLoginCode: string;
      viewerPasswordHash?: string;
      familyTreeName: string;
      familyTreeId: string | Types.ObjectId;
      createdTime?: Date | string;
    },
    session?: ClientSession | null
  ): Promise<ICustomerTenant> {
    const customerId = normalizeString(data.customerId).toUpperCase();
    const adminCode = normalizeString(data.adminCode).toUpperCase();
    const viewerLoginCode = normalizeString(data.viewerLoginCode).toUpperCase();
    const customerEmail = normalizeString(data.customerEmail).toLowerCase();
    const adminEmail =
      normalizeString(data.adminEmail).toLowerCase() ||
      customerEmail ||
      `${adminCode.toLowerCase()}@familyroots.heritage`;
    const familyObjectId =
      data.familyTreeId instanceof Types.ObjectId
        ? data.familyTreeId
        : new Types.ObjectId(data.familyTreeId);

    try {
      const [created] = await CustomerTenant.create(
        [
          {
            customerId,
            customerName: normalizeString(data.customerName),
            customerEmail: customerEmail || adminEmail,
            customerMobile: normalizeString(data.customerMobile),
            adminCode,
            adminEmail,
            adminPasswordHash: data.adminPasswordHash,
            viewerLoginCode,
            viewerPasswordHash: data.viewerPasswordHash || '',
            familyTreeName: normalizeString(data.familyTreeName),
            familyTreeId: familyObjectId,
            createdTime: data.createdTime ? new Date(data.createdTime) : new Date(),
          },
        ],
        { session: session || undefined }
      );
      return created;
    } catch (err) {
      mapMongoDuplicateError(err);
    }
  }

  async update(
    customerId: string,
    updates: {
      customerName: string;
      customerEmail: string;
      customerMobile: string;
      adminCode: string;
      adminEmail: string;
      adminPasswordHash?: string;
      viewerLoginCode: string;
      viewerPasswordHash?: string;
      familyTreeName: string;
    },
    session?: ClientSession | null
  ): Promise<ICustomerTenant | null> {
    const cleanId = normalizeString(customerId).toUpperCase();
    if (!cleanId) return null;

    const setFields: Record<string, unknown> = {
      customerName: normalizeString(updates.customerName),
      customerEmail: normalizeString(updates.customerEmail).toLowerCase(),
      customerMobile: normalizeString(updates.customerMobile),
      adminCode: normalizeString(updates.adminCode).toUpperCase(),
      adminEmail: normalizeString(updates.adminEmail || updates.customerEmail).toLowerCase(),
      viewerLoginCode: normalizeString(updates.viewerLoginCode).toUpperCase(),
      familyTreeName: normalizeString(updates.familyTreeName),
    };

    if (updates.adminPasswordHash) {
      setFields.adminPasswordHash = updates.adminPasswordHash;
    }
    if (updates.viewerPasswordHash) {
      setFields.viewerPasswordHash = updates.viewerPasswordHash;
    }

    try {
      return await CustomerTenant.findOneAndUpdate(
        { customerId: cleanId },
        { $set: setFields },
        { returnDocument: 'after', runValidators: true, session: session || undefined }
      ).exec();
    } catch (err) {
      mapMongoDuplicateError(err);
    }
  }

  async updatePasswords(
    customerId: string,
    updates: { adminPasswordHash?: string; viewerPasswordHash?: string },
    session?: ClientSession | null
  ): Promise<ICustomerTenant | null> {
    const cleanId = normalizeString(customerId).toUpperCase();
    if (!cleanId) return null;

    const setFields: Record<string, unknown> = {};
    if (updates.adminPasswordHash) {
      setFields.adminPasswordHash = updates.adminPasswordHash;
    }
    if (updates.viewerPasswordHash) {
      setFields.viewerPasswordHash = updates.viewerPasswordHash;
    }
    if (Object.keys(setFields).length === 0) {
      return this.findByCustomerId(cleanId, session);
    }

    return CustomerTenant.findOneAndUpdate(
      { customerId: cleanId },
      { $set: setFields },
      { returnDocument: 'after', session: session || undefined }
    ).exec();
  }

  async updateFamilyTreeId(
    customerId: string,
    familyTreeId: string | Types.ObjectId,
    session?: ClientSession | null
  ): Promise<ICustomerTenant | null> {
    const cleanId = normalizeString(customerId).toUpperCase();
    const idStr = typeof familyTreeId === 'string' ? familyTreeId.trim() : familyTreeId.toString();
    if (!cleanId || !Types.ObjectId.isValid(idStr)) return null;

    try {
      return await CustomerTenant.findOneAndUpdate(
        { customerId: cleanId },
        { $set: { familyTreeId: new Types.ObjectId(idStr) } },
        { returnDocument: 'after', session: session || undefined }
      ).exec();
    } catch (err) {
      mapMongoDuplicateError(err);
    }
  }

  async deleteByCustomerId(
    customerId: string,
    session?: ClientSession | null
  ): Promise<ICustomerTenant | null> {
    const cleanId = normalizeString(customerId).toUpperCase();
    if (!cleanId) return null;
    return CustomerTenant.findOneAndDelete(
      { customerId: cleanId },
      { session: session || undefined }
    ).exec();
  }
}

export const customerTenantRepository = new CustomerTenantRepository();

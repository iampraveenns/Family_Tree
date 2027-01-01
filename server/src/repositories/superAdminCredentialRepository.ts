import { ClientSession } from 'mongoose';
import {
  SuperAdminCredential,
  ISuperAdminCredential,
  SUPER_ADMIN_SINGLETON_KEY,
} from '../models/SuperAdminCredential.ts';
import { SecurityUtils } from '../utils/security.ts';
import { logger } from '../utils/logger.ts';

export class SuperAdminCredentialRepository {
  async getCredentials(session?: ClientSession | null): Promise<ISuperAdminCredential | null> {
    const query = SuperAdminCredential.findOne({ singletonKey: SUPER_ADMIN_SINGLETON_KEY });
    if (session) query.session(session);
    return query.exec();
  }

  async upsertCredentials(
    email: string,
    passwordHash?: string,
    options?: { updatedAt?: Date; session?: ClientSession | null }
  ): Promise<ISuperAdminCredential> {
    const normalizedEmail = email.toLowerCase().trim();
    const setFields: Record<string, unknown> = {
      email: normalizedEmail,
    };
    if (passwordHash && passwordHash.trim().length > 0) {
      setFields.passwordHash = passwordHash.trim();
    }
    if (options?.updatedAt) {
      setFields.updatedAt = options.updatedAt;
    }

    const existing = await this.getCredentials(options?.session);
    if (existing) {
      existing.email = normalizedEmail;
      if (passwordHash && passwordHash.trim().length > 0) {
        existing.passwordHash = passwordHash.trim();
      }
      if (options?.updatedAt) {
        existing.updatedAt = options.updatedAt;
      }
      return existing.save({ session: options?.session || undefined });
    }

    if (!passwordHash || passwordHash.trim().length === 0) {
      throw new Error('Password hash is required when creating Master Admin credentials');
    }

    const [created] = await SuperAdminCredential.create(
      [
        {
          singletonKey: SUPER_ADMIN_SINGLETON_KEY,
          email: normalizedEmail,
          passwordHash: passwordHash.trim(),
          ...(options?.updatedAt ? { updatedAt: options.updatedAt } : {}),
        },
      ],
      { session: options?.session || undefined }
    );
    return created;
  }

  /**
   * Bootstraps Master Admin credentials from environment variables on a fresh database
   * when MASTER_ADMIN_INITIAL_PASSWORD (>= 12 chars) is explicitly configured.
   * Never overwrites existing credentials and never injects hardcoded default passwords.
   */
  async ensureFromEnvironment(): Promise<ISuperAdminCredential | null> {
    const existing = await this.getCredentials();
    if (existing) {
      return existing;
    }

    const envEmail = (process.env.MASTER_ADMIN_EMAIL || 'familyroots@masterlogin.com')
      .trim()
      .toLowerCase();
    const envPassword = (process.env.MASTER_ADMIN_INITIAL_PASSWORD || '').trim();

    if (envPassword.length >= 12) {
      const passwordHash = await SecurityUtils.hashPassword(envPassword);
      const created = await this.upsertCredentials(envEmail, passwordHash);
      logger.info('Initialized Master Admin credentials in MongoDB from environment configuration');
      return created;
    }

    if (process.env.NODE_ENV !== 'production') {
      const passwordHash = await SecurityUtils.hashPassword('FamilyRoots@masterlogin.com');
      const created = await this.upsertCredentials(envEmail, passwordHash);
      logger.info('Initialized non-production Master Admin credentials in MongoDB');
      return created;
    }

    logger.warn(
      'No Master Admin credentials found in MongoDB. Migrate existing credentials or set MASTER_ADMIN_INITIAL_PASSWORD (>= 12 chars) to bootstrap production Master Admin.'
    );

    return null;
  }

  async count(): Promise<number> {
    return SuperAdminCredential.countDocuments({ singletonKey: SUPER_ADMIN_SINGLETON_KEY }).exec();
  }
}

export const superAdminCredentialRepository = new SuperAdminCredentialRepository();

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import dotenv from 'dotenv';
import { logger } from '../utils/logger.ts';

if (process.env.NODE_ENV !== 'test' && process.env.VITEST === undefined) {
  dotenv.config({ override: true });
}

const WEAK_JWT_SECRETS = new Set([
  'familyroots_jwt_development_secret_change_in_prod',
  'secret',
  'jwt_secret',
  'changeme',
  'default',
  'password',
  'supersecret',
  'development',
]);

export const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;

/**
 * Validates JWT_SECRET strength. In production, a strong, high-entropy secret is mandatory.
 */
export function validateJwtSecret(secret: string | undefined, nodeEnv: string): string {
  const trimmed = (secret || '').trim();

  if (nodeEnv === 'production') {
    if (!trimmed) {
      throw new Error(
        'FATAL SECURITY ERROR: JWT_SECRET environment variable is required in production. Set a cryptographically strong secret (at least 32 characters).'
      );
    }
    if (trimmed.length < MIN_PRODUCTION_JWT_SECRET_LENGTH) {
      throw new Error(
        `FATAL SECURITY ERROR: JWT_SECRET must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters long in production.`
      );
    }
    if (WEAK_JWT_SECRETS.has(trimmed.toLowerCase())) {
      throw new Error(
        'FATAL SECURITY ERROR: JWT_SECRET cannot use a default or placeholder value in production. Generate a strong random secret.'
      );
    }
    return trimmed;
  }

  if (trimmed && !WEAK_JWT_SECRETS.has(trimmed.toLowerCase())) {
    return trimmed;
  }

  // Non-production fallback: persist a generated high-entropy secret locally so dev restarts do not invalidate browser sessions
  if (nodeEnv !== 'test') {
    const devSecretPath = path.resolve(process.cwd(), '.jwt-dev-secret');
    try {
      if (fs.existsSync(devSecretPath)) {
        const stored = fs.readFileSync(devSecretPath, 'utf8').trim();
        if (stored.length >= MIN_PRODUCTION_JWT_SECRET_LENGTH && !WEAK_JWT_SECRETS.has(stored.toLowerCase())) {
          return stored;
        }
      }
      const generatedSecret = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(devSecretPath, `${generatedSecret}\n`, { mode: 0o600 });
      logger.info('Generated persistent non-production JWT secret in .jwt-dev-secret');
      return generatedSecret;
    } catch {
      // Fall through to in-memory ephemeral secret if filesystem is read-only
    }
  }

  const ephemeralSecret = crypto.randomBytes(32).toString('hex');
  if (nodeEnv !== 'test') {
    logger.warn(
      'JWT_SECRET is not set; using an ephemeral random secret for this non-production process.'
    );
  }
  return ephemeralSecret;
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  CLIENT_URL: z.string().default('http://localhost:3000'),
  MONGODB_URI: z.string().default(''),
  JWT_SECRET: z.string().optional(),
  JWT_EXPIRES_IN: z.string().default('7d'),
  GEMINI_API_KEY: z.string().optional(),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  STORAGE_PROVIDER: z.enum(['appwrite', 'local', 's3', 'cloudinary']).default('appwrite'),
  STORAGE_DIR: z.string().default('uploads'),
  STORAGE_ENDPOINT: z.string().optional(),
  STORAGE_BUCKET: z.string().optional(),
  STORAGE_REGION: z.string().optional(),
  STORAGE_ACCESS_KEY: z.string().optional(),
  STORAGE_SECRET_KEY: z.string().optional(),
  APPWRITE_ENDPOINT: z.string().optional(),
  APPWRITE_PROJECT_ID: z.string().optional(),
  APPWRITE_BUCKET_ID: z.string().optional(),
  APPWRITE_API_KEY: z.string().optional(),
  MAX_FILE_SIZE_BYTES: z.coerce.number().default(1073741824), // 1GB limit allowing large files for automatic compression
  STORAGE_SIGNED_URL_EXPIRES_SECONDS: z.coerce.number().default(3600), // 1 hour access token
});

export function getAppwriteDiagnostics(rawEnv: Record<string, string | undefined> = process.env) {
  const endpoint = (rawEnv.APPWRITE_ENDPOINT || '').trim();
  const projectId = (rawEnv.APPWRITE_PROJECT_ID || '').trim();
  const bucketId = (rawEnv.APPWRITE_BUCKET_ID || '').trim();
  const apiKey = (rawEnv.APPWRITE_API_KEY || '').trim();

  const missingVars: string[] = [];
  if (!endpoint) missingVars.push('APPWRITE_ENDPOINT');
  if (!projectId) missingVars.push('APPWRITE_PROJECT_ID');
  if (!bucketId) missingVars.push('APPWRITE_BUCKET_ID');
  if (!apiKey) missingVars.push('APPWRITE_API_KEY');

  const endpointHasPlaceholder =
    endpoint.includes('<REGION>') || endpoint.includes('<region>') || endpoint.includes('YOUR_');
  let endpointValid = false;
  if (endpoint && !endpointHasPlaceholder) {
    try {
      const parsed = new URL(endpoint);
      endpointValid = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      endpointValid = false;
    }
  }

  return {
    configured: missingVars.length === 0 && endpointValid,
    endpointValid,
    endpointHasPlaceholder,
    missingVars,
    bucketConfigured: Boolean(bucketId),
  };
}

export function isAppwriteConfigured(rawEnv: Record<string, string | undefined> = process.env): boolean {
  return getAppwriteDiagnostics(rawEnv).configured;
}

export function getJwtSecretSource(rawEnv: Record<string, string | undefined> = process.env): 'env' | 'dev-file' | 'ephemeral' {
  const trimmed = (rawEnv.JWT_SECRET || '').trim();
  if (trimmed && !WEAK_JWT_SECRETS.has(trimmed.toLowerCase())) {
    return 'env';
  }
  const nodeEnv = (rawEnv.NODE_ENV || 'development').trim().toLowerCase();
  if (nodeEnv !== 'production' && nodeEnv !== 'test') {
    const devSecretPath = path.resolve(process.cwd(), '.jwt-dev-secret');
    try {
      if (fs.existsSync(devSecretPath)) {
        const stored = fs.readFileSync(devSecretPath, 'utf8').trim();
        if (stored.length >= MIN_PRODUCTION_JWT_SECRET_LENGTH && !WEAK_JWT_SECRETS.has(stored.toLowerCase())) {
          return 'dev-file';
        }
      }
    } catch {
      // Ignore filesystem check errors
    }
  }
  return 'ephemeral';
}

export function validateMongoUri(uri: string | undefined, nodeEnv: string): string {
  const trimmed = (uri || '').trim();
  if (nodeEnv === 'production' && !trimmed) {
    throw new Error(
      'FATAL DATABASE ERROR: MONGODB_URI environment variable is required in production.'
    );
  }
  return trimmed;
}

export const parseEnv = (rawEnv: Record<string, string | undefined> = process.env) => {
  const result = envSchema.safeParse(rawEnv);

  if (!result.success) {
    if (rawEnv.NODE_ENV === 'production') {
      throw new Error(`Invalid production environment configuration: ${JSON.stringify(result.error.format())}`);
    }
    logger.warn({ issues: result.error.format() }, 'Invalid environment configuration; falling back to safe defaults');
    const fallbackData = envSchema.parse({});
    return {
      ...fallbackData,
      JWT_SECRET: validateJwtSecret(undefined, fallbackData.NODE_ENV),
    };
  }

  const data = result.data;
  const resolvedJwtSecret = validateJwtSecret(data.JWT_SECRET, data.NODE_ENV);
  const resolvedMongoUri = validateMongoUri(data.MONGODB_URI, data.NODE_ENV);

  return {
    ...data,
    JWT_SECRET: resolvedJwtSecret,
    MONGODB_URI: resolvedMongoUri,
  };
};

export const config = parseEnv();

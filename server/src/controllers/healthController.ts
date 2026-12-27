import fs from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import { database } from '../config/database.ts';
import { config, getJwtSecretSource, MIN_PRODUCTION_JWT_SECRET_LENGTH, resolveStorageProviderConfig } from '../config/index.ts';

function checkDirectoryWritable(dirPath: string): boolean {
  try {
    const resolved = path.resolve(process.cwd(), dirPath || 'uploads');
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export const getHealth = (req: Request, res: Response) => {
  const dbStatus = database.getStatus();
  const dbDiagnostics = database.getDiagnostics();

  const geminiConfigured = Boolean((process.env.GEMINI_API_KEY || '').trim());

  const jwtSecretSource = getJwtSecretSource(process.env);
  const jwtSecretValid =
    typeof config.JWT_SECRET === 'string' &&
    config.JWT_SECRET.trim().length >= MIN_PRODUCTION_JWT_SECRET_LENGTH;

  const storageDir = config.STORAGE_DIR || 'uploads';
  const directoryWritable = checkDirectoryWritable(storageDir);

  const storageConfig = resolveStorageProviderConfig(process.env, config.STORAGE_PROVIDER);
  const storageProvider = storageConfig.provider;
  const activeStorageDriver = storageConfig.activeDriver;
  const storageValid =
    activeStorageDriver === 'local' && !storageConfig.fallbackActive
      ? directoryWritable
      : storageConfig.configured;

  let mongoMode: 'atlas' | 'external' | 'in-memory-fallback' | 'in-memory' | 'disconnected' = 'disconnected';
  if (dbStatus.isConnected) {
    if (dbStatus.provider === 'atlas') {
      mongoMode = 'atlas';
    } else if (dbStatus.provider === 'external') {
      mongoMode = 'external';
    } else if (dbDiagnostics.fallbackActive) {
      mongoMode = 'in-memory-fallback';
    } else {
      mongoMode = 'in-memory';
    }
  }

  return res.status(200).json({
    success: true,
    message: 'FamilyRoots API is running',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || config.NODE_ENV,
    database: {
      connected: dbStatus.isConnected,
      status: dbStatus.isConnected ? 'connected' : 'offline_fallback',
      provider: dbStatus.provider,
      name: dbStatus.name ?? null,
    },
    services: {
      mongodb: {
        connected: dbStatus.isConnected,
        mode: mongoMode,
        provider: dbStatus.provider,
        name: dbStatus.name ?? null,
        configuredUri: dbDiagnostics.configuredExternalUri,
        fallbackActive: dbDiagnostics.fallbackActive,
        fallbackReason: dbDiagnostics.fallbackReason,
        lastError: dbDiagnostics.lastConnectionError,
      },
      ai: {
        provider: 'gemini',
        geminiApiKeyConfigured: geminiConfigured,
        mode: geminiConfigured ? 'live-gemini' : 'deterministic-fallback',
      },
      auth: {
        jwtSecretValid,
        jwtSecretSource,
        jwtExpiresIn: config.JWT_EXPIRES_IN,
        masterAdminEmailConfigured: Boolean((process.env.MASTER_ADMIN_EMAIL || '').trim()),
      },
      storage: {
        provider: storageProvider,
        activeDriver: activeStorageDriver,
        valid: storageValid,
        fallbackActive: storageConfig.fallbackActive,
        diagnostic: storageConfig.diagnostic,
        appwriteConfigured: storageConfig.appwrite.configured,
        appwriteEndpointValid: storageConfig.appwrite.endpointValid,
        appwriteEndpointHasPlaceholder: storageConfig.appwrite.endpointHasPlaceholder,
        appwriteBucketConfigured: storageConfig.appwrite.bucketConfigured,
        appwriteMissingVars: storageConfig.appwrite.missingVars,
        directory: storageDir,
        directoryWritable,
        s3Configured: storageConfig.s3.configured,
        s3MissingVars: storageConfig.s3.missingVars,
        cloudinaryConfigured: storageConfig.cloudinary.configured,
        cloudinaryMissingVars: storageConfig.cloudinary.missingVars,
      },
    },
  });
};

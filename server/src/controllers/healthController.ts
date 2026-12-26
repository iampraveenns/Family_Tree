import fs from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import { database } from '../config/database.ts';
import { config, getAppwriteDiagnostics, getJwtSecretSource, MIN_PRODUCTION_JWT_SECRET_LENGTH } from '../config/index.ts';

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

  const storageProvider = config.STORAGE_PROVIDER;
  const storageDir = config.STORAGE_DIR || 'uploads';
  const directoryWritable = checkDirectoryWritable(storageDir);

  const appwriteDiag = getAppwriteDiagnostics(process.env);

  const s3MissingVars = [
    ...(!(process.env.STORAGE_BUCKET || '').trim() ? ['STORAGE_BUCKET'] : []),
    ...(!(process.env.STORAGE_ACCESS_KEY || '').trim() ? ['STORAGE_ACCESS_KEY'] : []),
    ...(!(process.env.STORAGE_SECRET_KEY || '').trim() ? ['STORAGE_SECRET_KEY'] : []),
  ];
  const s3Configured = s3MissingVars.length === 0;

  const cloudinaryMissingVars = [
    ...(!(process.env.CLOUDINARY_CLOUD_NAME || '').trim() ? ['CLOUDINARY_CLOUD_NAME'] : []),
    ...(!(process.env.CLOUDINARY_API_KEY || '').trim() ? ['CLOUDINARY_API_KEY'] : []),
    ...(!(process.env.CLOUDINARY_API_SECRET || '').trim() ? ['CLOUDINARY_API_SECRET'] : []),
  ];
  const cloudinaryConfigured = cloudinaryMissingVars.length === 0;

  let storageValid = directoryWritable;
  let activeStorageDriver: 'appwrite' | 'local' | 's3' | 'cloudinary' | 'unconfigured' = 'local';
  if (storageProvider === 'appwrite') {
    storageValid = appwriteDiag.configured;
    activeStorageDriver = appwriteDiag.configured ? 'appwrite' : 'unconfigured';
  } else if (storageProvider === 's3') {
    storageValid = s3Configured;
    activeStorageDriver = s3Configured ? 's3' : 'local';
  } else if (storageProvider === 'cloudinary') {
    storageValid = cloudinaryConfigured;
    activeStorageDriver = cloudinaryConfigured ? 'cloudinary' : 'local';
  }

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
        appwriteConfigured: appwriteDiag.configured,
        appwriteEndpointValid: appwriteDiag.endpointValid,
        appwriteMissingVars: appwriteDiag.missingVars,
        directory: storageDir,
        directoryWritable,
        s3Configured,
        s3MissingVars,
        cloudinaryConfigured,
        cloudinaryMissingVars,
      },
    },
  });
};

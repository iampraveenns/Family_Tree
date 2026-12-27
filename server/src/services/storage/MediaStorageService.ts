import fs from 'fs';
import path from 'path';
import { config, resolveStorageProviderConfig } from '../../config/index.ts';
import { logger } from '../../utils/logger.ts';
import {
  AppwriteStorageService,
  createSignedMediaToken,
  verifySignedMediaToken,
  type AppwriteFileUploadResult,
} from './AppwriteStorageService.ts';

export { AppwriteStorageService, createSignedMediaToken, verifySignedMediaToken };
export type { AppwriteFileUploadResult };

export interface StorageStreamResult {
  stream: NodeJS.ReadableStream;
  totalSize: number;
  contentLength: number;
  contentRange?: string;
  mimeType?: string;
}

export interface IMediaStorageService {
  provider?: 'appwrite' | 'local' | 's3' | 'cloudinary';
  saveFile(key: string, buffer: Buffer, mimeType: string): Promise<void>;
  uploadFileWithMetadata?(
    key: string,
    buffer: Buffer,
    mimeType: string,
    originalFileName?: string
  ): Promise<AppwriteFileUploadResult>;
  getFileStream(key: string, range?: { start: number; end: number }): Promise<StorageStreamResult>;
  getFileBuffer(key: string): Promise<Buffer>;
  deleteFile(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  generateSignedUrl(
    mediaId: string,
    options?: {
      expiresInSeconds?: number;
      isThumbnail?: boolean;
      purpose?: 'stream' | 'thumbnail' | 'view' | 'download';
    }
  ): string;
  verifySignedUrl(mediaId: string, token: string, expires: number, isThumbnail?: boolean): boolean;
}

/**
 * Local file system media storage service.
 * Retained strictly for reading legacy pre-migration local files and explicit local-only dev/tests.
 */
export class LocalStorageService implements IMediaStorageService {
  readonly provider = 'local' as const;
  private baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = path.resolve(process.cwd(), baseDir || config.STORAGE_DIR || 'uploads');
    this.ensureDirectoryExists(this.baseDir);
  }

  private ensureDirectoryExists(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  }

  private resolveSafePath(key: string): string {
    const normalizedKey = path.normalize(key).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.resolve(this.baseDir, normalizedKey);

    // Prevent directory traversal attacks (ensure strict directory boundary)
    if (fullPath !== this.baseDir && !fullPath.startsWith(this.baseDir + path.sep)) {
      throw new Error(`Security Violation: Path traversal detected for key '${key}'`);
    }

    return fullPath;
  }

  async saveFile(key: string, buffer: Buffer, _mimeType: string): Promise<void> {
    const filePath = this.resolveSafePath(key);
    const parentDir = path.dirname(filePath);
    await fs.promises.mkdir(parentDir, { recursive: true });
    await fs.promises.writeFile(filePath, buffer);
  }

  async getFileStream(key: string, range?: { start: number; end: number }): Promise<StorageStreamResult> {
    const filePath = this.resolveSafePath(key);

    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found at storage key '${key}'`);
    }

    const stat = await fs.promises.stat(filePath);
    const totalSize = stat.size;

    if (range) {
      let { start, end } = range;
      if (isNaN(start)) start = 0;
      if (isNaN(end) || end >= totalSize) end = totalSize - 1;

      if (start > end || start >= totalSize) {
        throw new Error(`Requested range not satisfiable: ${start}-${end}/${totalSize}`);
      }

      const stream = fs.createReadStream(filePath, { start, end });
      const contentLength = end - start + 1;
      const contentRange = `bytes ${start}-${end}/${totalSize}`;

      return {
        stream,
        totalSize,
        contentLength,
        contentRange,
      };
    }

    const stream = fs.createReadStream(filePath);
    return {
      stream,
      totalSize,
      contentLength: totalSize,
    };
  }

  async getFileBuffer(key: string): Promise<Buffer> {
    const filePath = this.resolveSafePath(key);
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found at storage key '${key}'`);
    }
    return fs.promises.readFile(filePath);
  }

  async deleteFile(key: string): Promise<void> {
    const filePath = this.resolveSafePath(key);
    if (fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath);
    }
  }

  async exists(key: string): Promise<boolean> {
    const filePath = this.resolveSafePath(key);
    return fs.existsSync(filePath);
  }

  /**
   * Generates a tamper-proof, short-lived HMAC signed access URL.
   */
  generateSignedUrl(
    mediaId: string,
    options?: {
      expiresInSeconds?: number;
      isThumbnail?: boolean;
      purpose?: 'stream' | 'thumbnail' | 'view' | 'download';
    }
  ): string {
    return createSignedMediaToken(mediaId, options).url;
  }

  /**
   * Verifies an HMAC signed access URL token and expiry timestamp.
   */
  verifySignedUrl(mediaId: string, token: string, expires: number, isThumbnail: boolean = false): boolean {
    return verifySignedMediaToken(mediaId, token, expires, isThumbnail);
  }
}

/**
 * Cloud S3 / Cloudflare R2 / Google Cloud Storage abstraction stub.
 * Pluggable provider when STORAGE_PROVIDER is set to 's3'.
 */
export class S3StorageService implements IMediaStorageService {
  readonly provider = 's3' as const;

  constructor() {
    logger.info('Initialized S3StorageService provider abstraction for cloud deployment');
  }

  async saveFile(key: string, _buffer: Buffer, _mimeType: string): Promise<void> {
    logger.info({ key }, 'S3StorageService: Uploading file to cloud bucket');
  }

  async getFileStream(key: string, _range?: { start: number; end: number }): Promise<StorageStreamResult> {
    throw new Error(`S3 cloud streaming for ${key} requires cloud bucket configuration`);
  }

  async getFileBuffer(_key: string): Promise<Buffer> {
    throw new Error('S3 cloud buffer retrieval requires cloud bucket configuration');
  }

  async deleteFile(key: string): Promise<void> {
    logger.info({ key }, 'S3StorageService: Deleting file from cloud bucket');
  }

  async exists(_key: string): Promise<boolean> {
    return true;
  }

  generateSignedUrl(
    mediaId: string,
    options?: {
      expiresInSeconds?: number;
      isThumbnail?: boolean;
      purpose?: 'stream' | 'thumbnail' | 'view' | 'download';
    }
  ): string {
    return createSignedMediaToken(mediaId, options).url;
  }

  verifySignedUrl(mediaId: string, token: string, expires: number, isThumbnail: boolean = false): boolean {
    return verifySignedMediaToken(mediaId, token, expires, isThumbnail);
  }
}

// Storage Service Factory Singleton
let activeStorageService: IMediaStorageService | null = null;
let activeServiceIsInjected = false;
let activeServiceKey: string | null = null;
let legacyLocalStorageService: LocalStorageService | null = null;

export function setMediaStorageService(service: IMediaStorageService | null): void {
  activeStorageService = service;
  activeServiceIsInjected = service !== null;
  activeServiceKey = null;
}

export function resetMediaStorageService(): void {
  activeStorageService = null;
  activeServiceIsInjected = false;
  activeServiceKey = null;
}

export function getLegacyLocalStorageService(): LocalStorageService {
  if (!legacyLocalStorageService) {
    legacyLocalStorageService = new LocalStorageService();
  }
  return legacyLocalStorageService;
}

export function getMediaStorageService(): IMediaStorageService {
  if (activeStorageService && activeServiceIsInjected) {
    return activeStorageService;
  }

  const resolved = resolveStorageProviderConfig(process.env, config.STORAGE_PROVIDER);
  const nextKey = `${resolved.provider}:${resolved.activeDriver}`;

  if (!activeStorageService || activeServiceKey !== nextKey) {
    if (resolved.provider === 'appwrite') {
      if (resolved.appwrite.configured) {
        logger.info(
          { provider: resolved.provider, activeDriver: resolved.activeDriver },
          'Selected AppwriteStorageService as active media storage driver'
        );
      } else {
        logger.warn(
          {
            provider: resolved.provider,
            activeDriver: resolved.activeDriver,
            missingVars: resolved.appwrite.missingVars,
            endpointValid: resolved.appwrite.endpointValid,
            endpointHasPlaceholder: resolved.appwrite.endpointHasPlaceholder,
          },
          resolved.diagnostic || 'Appwrite storage is not fully configured; refusing silent local fallback'
        );
      }
      activeStorageService = new AppwriteStorageService();
    } else if (resolved.activeDriver === 's3') {
      activeStorageService = new S3StorageService();
    } else {
      if (resolved.fallbackActive && resolved.diagnostic) {
        logger.warn(
          { provider: resolved.provider, activeDriver: resolved.activeDriver },
          resolved.diagnostic
        );
      }
      activeStorageService = new LocalStorageService();
    }
    activeServiceIsInjected = false;
    activeServiceKey = nextKey;
  }

  return activeStorageService;
}

/**
 * Resolves a browser-renderable profile photo URL at read time.
 * - Legacy Base64 data: URIs and external http(s) URLs are returned untouched.
 * - Appwrite-backed profile photos (/api/media/:id/view or profilePhotoMediaId) get a short-lived HMAC signed URL.
 */
export function resolveSignedProfilePhotoUrl(
  profilePhoto?: string | null,
  profilePhotoMediaId?: any
): string | undefined {
  if (typeof profilePhoto === 'string' && profilePhoto.startsWith('data:')) {
    return profilePhoto;
  }
  if (typeof profilePhoto === 'string' && /^https?:\/\//i.test(profilePhoto)) {
    return profilePhoto;
  }
  if (profilePhotoMediaId) {
    const mediaId = typeof profilePhotoMediaId === 'object' && profilePhotoMediaId !== null
      ? (profilePhotoMediaId._id || profilePhotoMediaId.id || profilePhotoMediaId).toString()
      : String(profilePhotoMediaId);
    if (mediaId && mediaId.length >= 12) {
      return createSignedMediaToken(mediaId, { isThumbnail: false, purpose: 'view' }).url;
    }
  }
  if (typeof profilePhoto === 'string') {
    const match = profilePhoto.match(/^\/api\/media\/([a-f0-9]{24})\/(?:view|stream|thumbnail)(?:\?|$)/i);
    if (match && !profilePhoto.includes('token=')) {
      return createSignedMediaToken(match[1], { isThumbnail: false, purpose: 'view' }).url;
    }
    return profilePhoto;
  }
  return undefined;
}

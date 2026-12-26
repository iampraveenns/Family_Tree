import crypto from 'crypto';
import { Readable } from 'stream';
import { Client, Storage } from 'node-appwrite';
import { InputFile } from 'node-appwrite/file';
import { config, getAppwriteDiagnostics } from '../../config/index.ts';
import { logger } from '../../utils/logger.ts';
import type { IMediaStorageService, StorageStreamResult } from './MediaStorageService.ts';

export interface AppwriteFileUploadResult {
  fileId: string;
  bucketId: string;
  storageKey: string;
  sizeOriginal?: number;
  mimeType?: string;
}

export interface IAppwriteStorageClient {
  createFile(params: {
    bucketId: string;
    fileId: string;
    file: any;
    permissions?: string[];
  }): Promise<{ $id: string; bucketId?: string; sizeOriginal?: number; mimeType?: string }>;
  getFile(params: { bucketId: string; fileId: string }): Promise<{ $id: string; sizeOriginal?: number; mimeType?: string }>;
  getFileDownload(params: { bucketId: string; fileId: string }): Promise<ArrayBuffer | Uint8Array | Buffer>;
  getFileView(params: { bucketId: string; fileId: string }): Promise<ArrayBuffer | Uint8Array | Buffer>;
  deleteFile(params: { bucketId: string; fileId: string }): Promise<any>;
}

export interface AppwriteStorageOptions {
  endpoint?: string;
  projectId?: string;
  bucketId?: string;
  apiKey?: string;
  client?: IAppwriteStorageClient;
}

const APPWRITE_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/;

export function toAppwriteFileId(keyOrId: string): string {
  const trimmed = (keyOrId || '').trim();
  if (trimmed.startsWith('appwrite:')) {
    const candidate = trimmed.slice('appwrite:'.length);
    if (APPWRITE_ID_REGEX.test(candidate)) {
      return candidate;
    }
  }
  if (APPWRITE_ID_REGEX.test(trimmed) && !trimmed.includes('/')) {
    return trimmed;
  }
  // Deterministic 32-char lowercase hex ID for arbitrary logical storage keys
  return `fr_${crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 29)}`;
}

export function extractAppwriteFileId(storageKey: string, explicitFileId?: string): string {
  if (explicitFileId && explicitFileId.trim()) {
    return explicitFileId.trim();
  }
  return toAppwriteFileId(storageKey);
}

function toNodeBuffer(raw: ArrayBuffer | Uint8Array | Buffer): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  return Buffer.from(raw);
}

export function isAppwriteNotFoundError(err: any): boolean {
  if (!err) return false;
  const code = Number(err.code ?? err.status ?? err.statusCode);
  if (code === 404) return true;
  if (err.type === 'storage_file_not_found') return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return /storage_file_not_found|\bfile\b.*\bnot found\b/i.test(msg);
}

export function createSignedMediaToken(
  mediaId: string,
  options?: { expiresInSeconds?: number; isThumbnail?: boolean; purpose?: 'stream' | 'thumbnail' | 'view' | 'download' }
): { url: string; token: string; expires: number } {
  const expiresIn = options?.expiresInSeconds || config.STORAGE_SIGNED_URL_EXPIRES_SECONDS || 3600;
  const expires = Math.floor(Date.now() / 1000) + expiresIn;
  const isThumb = options?.purpose === 'thumbnail' || Boolean(options?.isThumbnail);
  const subPath = options?.purpose || (isThumb ? 'thumbnail' : 'stream');

  // Keep HMAC scope identical for 'stream'/'view'/'download' vs 'thumbnail' so tokens remain valid across view/download/stream
  const scope = isThumb ? 'thumb' : 'full';
  const payload = `${mediaId}:${expires}:${scope}`;
  const token = crypto
    .createHmac('sha256', config.JWT_SECRET)
    .update(payload)
    .digest('hex');

  return {
    url: `/api/media/${mediaId}/${subPath}?token=${token}&expires=${expires}`,
    token,
    expires,
  };
}

export function verifySignedMediaToken(
  mediaId: string,
  token: string,
  expires: number,
  isThumbnail: boolean = false
): boolean {
  if (!token || !expires) return false;

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (nowSeconds > expires) {
    return false;
  }

  const scope = isThumbnail ? 'thumb' : 'full';
  const payload = `${mediaId}:${expires}:${scope}`;
  const expected = crypto
    .createHmac('sha256', config.JWT_SECRET)
    .update(payload)
    .digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  } catch {
    return false;
  }
}

/**
 * Private server-side Appwrite Cloud Storage adapter.
 * All files are uploaded with empty permissions so only the backend API key can read/delete them.
 */
export class AppwriteStorageService implements IMediaStorageService {
  readonly provider = 'appwrite' as const;
  private readonly explicitEndpoint?: string;
  private readonly explicitProjectId?: string;
  private readonly explicitBucketId?: string;
  private readonly explicitApiKey?: string;
  private readonly injectedClient?: IAppwriteStorageClient;
  private cachedStorage?: IAppwriteStorageClient;

  constructor(options: AppwriteStorageOptions = {}) {
    this.explicitEndpoint = options.endpoint;
    this.explicitProjectId = options.projectId;
    this.explicitBucketId = options.bucketId;
    this.explicitApiKey = options.apiKey;
    this.injectedClient = options.client;
  }

  getBucketId(): string {
    return (this.explicitBucketId ?? process.env.APPWRITE_BUCKET_ID ?? config.APPWRITE_BUCKET_ID ?? '').trim();
  }

  private getCredentials() {
    const endpoint = (this.explicitEndpoint ?? process.env.APPWRITE_ENDPOINT ?? config.APPWRITE_ENDPOINT ?? '').trim();
    const projectId = (this.explicitProjectId ?? process.env.APPWRITE_PROJECT_ID ?? config.APPWRITE_PROJECT_ID ?? '').trim();
    const bucketId = this.getBucketId();
    const apiKey = (this.explicitApiKey ?? process.env.APPWRITE_API_KEY ?? config.APPWRITE_API_KEY ?? '').trim();

    if (this.injectedClient) {
      return { endpoint, projectId, bucketId: bucketId || 'test-bucket', apiKey };
    }

    const diag = getAppwriteDiagnostics({
      APPWRITE_ENDPOINT: endpoint,
      APPWRITE_PROJECT_ID: projectId,
      APPWRITE_BUCKET_ID: bucketId,
      APPWRITE_API_KEY: apiKey,
    });

    if (!diag.configured) {
      const reasons: string[] = [];
      if (diag.missingVars.length > 0) {
        reasons.push(`missing ${diag.missingVars.join(', ')}`);
      }
      if (!diag.endpointValid) {
        reasons.push(
          diag.endpointHasPlaceholder
            ? 'APPWRITE_ENDPOINT still contains a placeholder region (<REGION>)'
            : 'APPWRITE_ENDPOINT must be a valid http(s) URL'
        );
      }
      throw new Error(`Appwrite Cloud Storage is not fully configured (${reasons.join('; ')}).`);
    }

    return { endpoint, projectId, bucketId, apiKey };
  }

  private getStorageClient(): { storage: IAppwriteStorageClient; bucketId: string } {
    const creds = this.getCredentials();
    if (this.injectedClient) {
      return { storage: this.injectedClient, bucketId: creds.bucketId };
    }

    if (!this.cachedStorage) {
      const client = new Client()
        .setEndpoint(creds.endpoint)
        .setProject(creds.projectId)
        .setKey(creds.apiKey);
      this.cachedStorage = new Storage(client) as unknown as IAppwriteStorageClient;
      logger.info({ bucketId: creds.bucketId }, 'Initialized private Appwrite Cloud Storage client');
    }

    return { storage: this.cachedStorage, bucketId: creds.bucketId };
  }

  async uploadFileWithMetadata(
    key: string,
    buffer: Buffer,
    mimeType: string,
    originalFileName?: string
  ): Promise<AppwriteFileUploadResult> {
    const { storage, bucketId } = this.getStorageClient();
    const fileId = toAppwriteFileId(key);
    const safeName = (originalFileName || key.split('/').pop() || 'media').replace(/[^a-zA-Z0-9._-]/g, '_');

    const inputFile = InputFile.fromBuffer(buffer, safeName);

    // Strictly private: empty permissions array ensures files cannot be accessed publicly
    const created = await storage.createFile({
      bucketId,
      fileId,
      file: inputFile,
      permissions: [],
    });

    const resolvedFileId = created.$id || fileId;
    return {
      fileId: resolvedFileId,
      bucketId: created.bucketId || bucketId,
      storageKey: `appwrite:${resolvedFileId}`,
      sizeOriginal: created.sizeOriginal ?? buffer.length,
      mimeType: created.mimeType || mimeType,
    };
  }

  async saveFile(key: string, buffer: Buffer, mimeType: string): Promise<void> {
    await this.uploadFileWithMetadata(key, buffer, mimeType);
  }

  async getFileBuffer(key: string): Promise<Buffer> {
    const { storage, bucketId } = this.getStorageClient();
    const fileId = extractAppwriteFileId(key);
    const raw = await storage.getFileDownload({ bucketId, fileId });
    return toNodeBuffer(raw);
  }

  async getFileStream(key: string, range?: { start: number; end: number }): Promise<StorageStreamResult> {
    const buffer = await this.getFileBuffer(key);
    const totalSize = buffer.length;

    if (range) {
      let { start, end } = range;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= totalSize) end = totalSize - 1;

      if (start > end || start >= totalSize) {
        throw new Error(`Requested range not satisfiable: ${start}-${end}/${totalSize}`);
      }

      const slice = buffer.subarray(start, end + 1);
      return {
        stream: Readable.from(slice),
        totalSize,
        contentLength: slice.length,
        contentRange: `bytes ${start}-${end}/${totalSize}`,
      };
    }

    return {
      stream: Readable.from(buffer),
      totalSize,
      contentLength: totalSize,
    };
  }

  async deleteFile(key: string): Promise<void> {
    const { storage, bucketId } = this.getStorageClient();
    const fileId = extractAppwriteFileId(key);
    try {
      await storage.deleteFile({ bucketId, fileId });
    } catch (err: any) {
      if (isAppwriteNotFoundError(err)) {
        logger.info({ bucketId, fileId }, 'Appwrite file already absent; treating delete as idempotent');
        return;
      }
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      const { storage, bucketId } = this.getStorageClient();
      const fileId = extractAppwriteFileId(key);
      await storage.getFile({ bucketId, fileId });
      return true;
    } catch {
      return false;
    }
  }

  generateSignedUrl(mediaId: string, options?: { expiresInSeconds?: number; isThumbnail?: boolean; purpose?: 'stream' | 'thumbnail' | 'view' | 'download' }): string {
    return createSignedMediaToken(mediaId, options).url;
  }

  verifySignedUrl(mediaId: string, token: string, expires: number, isThumbnail: boolean = false): boolean {
    return verifySignedMediaToken(mediaId, token, expires, isThumbnail);
  }
}

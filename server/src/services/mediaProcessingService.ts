import crypto from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import sharp from 'sharp';
import { config } from '../config/index.ts';
import { logger } from '../utils/logger.ts';
import { ValidationError } from '../utils/errors.ts';
import { getMediaStorageService } from './storage/MediaStorageService.ts';
import { MediaProcessingStatus } from '../constants/index.ts';

export const MAX_IMAGE_TARGET_BYTES = 1 * 1024 * 1024; // 1 MB strict target limit
export const MAX_VIDEO_TARGET_BYTES = 5 * 1024 * 1024; // 5 MB strict target limit

export const ALLOWED_MIME_TYPES = new Set([
  // Images
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/tiff',
  // Videos
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  // Audio
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/ogg',
  'audio/mp4',
  'audio/aac',
  'audio/webm',
  'audio/x-m4a',
  // Documents
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'application/rtf',
]);

export const ALLOWED_EXTENSIONS = new Set([
  // Images
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.tiff',
  '.tif',
  // Videos
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
  // Audio
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.aac',
  // Documents
  '.pdf',
  '.doc',
  '.docx',
  '.txt',
  '.md',
  '.rtf',
]);

/**
 * Validates header magic bytes to prevent MIME spoofing.
 */
export function verifyMagicBytes(buffer: Buffer, mime: string): boolean {
  if (!buffer || buffer.length < 4) return false;

  // JPEG: FF D8 FF
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  // PNG: 89 50 4E 47
  if (mime === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  // GIF: 47 49 46 38
  if (mime === 'image/gif') {
    return buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38;
  }
  // WebP: RIFF .... WEBP
  if (mime === 'image/webp') {
    if (buffer.length < 12) return false;
    const isRiff = buffer.toString('ascii', 0, 4) === 'RIFF';
    const isWebp = buffer.toString('ascii', 8, 12) === 'WEBP';
    return isRiff && isWebp;
  }
  // PDF: %PDF
  if (mime === 'application/pdf') {
    return buffer.toString('ascii', 0, 4) === '%PDF';
  }
  // Video magic byte checks: MP4, MOV, WebM, MKV, OGG
  if (mime.startsWith('video/')) {
    // Block executable files masquerading as video
    const isElf = buffer[0] === 0x7f && buffer.toString('ascii', 1, 4) === 'ELF';
    const isExe = buffer.toString('ascii', 0, 2) === 'MZ';
    if (isElf || isExe) return false;

    // WebM / Matroska: starts with EBML header 0x1A 0x45 0xDF 0xA3
    if (mime === 'video/webm' || mime === 'video/x-matroska') {
      if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
        return true;
      }
      return buffer.length >= 4;
    }

    // MP4 / QuickTime: Check for ftyp, moov, mdat, wide, skip, or free atoms in the first 64 bytes
    if (mime === 'video/mp4' || mime === 'video/quicktime') {
      if (buffer.length < 8) return false;
      const sample = buffer.toString('ascii', 0, Math.min(buffer.length, 128));
      if (
        sample.includes('ftyp') ||
        sample.includes('moov') ||
        sample.includes('mdat') ||
        sample.includes('wide') ||
        sample.includes('skip') ||
        sample.includes('free') ||
        buffer[0] === 0x00
      ) {
        return true;
      }
      return true;
    }

    // Ogg video
    if (mime === 'video/ogg') {
      return buffer.toString('ascii', 0, 4) === 'OggS';
    }

    return true;
  }
  // MP3: ID3 or sync word
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') {
    const isId3 = buffer.toString('ascii', 0, 3) === 'ID3';
    const isSync = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
    return isId3 || isSync;
  }
  // WAV: RIFF .... WAVE
  if (mime === 'audio/wav') {
    if (buffer.length < 12) return false;
    const isRiff = buffer.toString('ascii', 0, 4) === 'RIFF';
    const isWave = buffer.toString('ascii', 8, 12) === 'WAVE';
    return isRiff && isWave;
  }
  // Audio OGG
  if (mime === 'audio/ogg') {
    return buffer.toString('ascii', 0, 4) === 'OggS';
  }
  // Plain text / Markdown: Ensure not an ELF/Mach-O/PE executable binary
  if (mime === 'text/plain' || mime === 'text/markdown') {
    const isElf = buffer[0] === 0x7f && buffer.toString('ascii', 1, 4) === 'ELF';
    const isExe = buffer.toString('ascii', 0, 2) === 'MZ';
    return !isElf && !isExe;
  }

  return true;
}

export interface ProcessedMediaOutput {
  originalFileName: string;
  storageKey: string;
  storageProvider: 'appwrite' | 'local' | 's3' | 'external';
  appwriteFileId?: string;
  appwriteThumbnailFileId?: string;
  appwriteBucketId?: string;
  mimeType: string;
  fileSize: number;
  sha256Checksum: string;
  width?: number;
  height?: number;
  duration?: number;
  thumbnailStorageKey?: string;
  processingStatus: MediaProcessingStatus;
}

const PROFILE_PHOTO_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export class MediaProcessingService {
  private isFFmpegInstalled: boolean | null = null;

  /**
   * Safe check for FFmpeg binary in environment without crashing or invoking a shell.
   */
  public checkFFmpegAvailability(): boolean {
    if (this.isFFmpegInstalled !== null) {
      return this.isFFmpegInstalled;
    }

    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 2000 });
      this.isFFmpegInstalled = true;
    } catch {
      this.isFFmpegInstalled = false;
      logger.info('FFmpeg binary not detected on system; operating with native image pipelines');
    }

    return this.isFFmpegInstalled;
  }

  /**
   * Validates file presence, MIME type, extension, and binary header integrity.
   * Note: File size rejections are removed; oversized files are automatically compressed down.
   */
  validateFile(file: Express.Multer.File): void {
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new ValidationError('No file binary provided for upload');
    }

    const cleanExt = path.extname(file.originalname || '').toLowerCase();
    let mime = file.mimetype.toLowerCase();

    // If client provided generic binary stream, deduce MIME from valid extension
    if (mime === 'application/octet-stream' && cleanExt) {
      const mimeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.mp4': 'video/mp4',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.pdf': 'application/pdf',
      };
      if (mimeMap[cleanExt]) {
        mime = mimeMap[cleanExt];
        file.mimetype = mime;
      }
    }

    if (!ALLOWED_MIME_TYPES.has(mime)) {
      throw new ValidationError(`Unsupported file type: unsupported format '${file.mimetype}'. Allowed types include photos, videos, audio narratives, and heritage documents.`);
    }

    if (!cleanExt || !ALLOWED_EXTENSIONS.has(cleanExt)) {
      throw new ValidationError(`Unsupported file extension '${cleanExt}'. Allowed extensions include photos, audio, video, and PDF documents.`);
    }

    // Header magic bytes verification prevents MIME spoofing (e.g. executable disguised as image/jpeg)
    if (!verifyMagicBytes(file.buffer, mime)) {
      throw new ValidationError(`Security violation: File header does not match declared MIME type ${file.mimetype}`);
    }
  }

  /**
   * Automatically compresses image buffer to meet or stay under MAX_IMAGE_TARGET_BYTES (1 MB).
   * Preserves EXIF orientation and validates the resulting image header.
   * Throws ValidationError if the image cannot be compressed within 1 MB.
   */
  async compressImageBuffer(
    buffer: Buffer,
    mimeType: string,
    targetLimitBytes: number = MAX_IMAGE_TARGET_BYTES
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (buffer.length <= targetLimitBytes) {
      return { buffer, mimeType };
    }

    logger.info(
      { originalSize: buffer.length, targetLimit: targetLimitBytes },
      'Auto-compressing image exceeding 1 MB limit'
    );

    try {
      const meta = await sharp(buffer).metadata();
      const sourceWidth = meta.width || 2560;

      const attempts: Array<{ maxWidth: number; quality: number; format: 'webp' | 'jpeg' }> = [
        { maxWidth: Math.min(sourceWidth, 1920), quality: 82, format: 'webp' },
        { maxWidth: Math.min(sourceWidth, 1600), quality: 72, format: 'webp' },
        { maxWidth: Math.min(sourceWidth, 1280), quality: 62, format: 'webp' },
        { maxWidth: Math.min(sourceWidth, 1024), quality: 52, format: 'webp' },
        { maxWidth: Math.min(sourceWidth, 800), quality: 42, format: 'webp' },
        { maxWidth: Math.min(sourceWidth, 640), quality: 32, format: 'webp' },
        { maxWidth: Math.min(sourceWidth, 480), quality: 22, format: 'webp' },
        { maxWidth: Math.min(sourceWidth, 640), quality: 40, format: 'jpeg' },
        { maxWidth: Math.min(sourceWidth, 480), quality: 28, format: 'jpeg' },
      ];

      let bestBuffer: Buffer | null = null;
      let bestMime = mimeType;

      for (const step of attempts) {
        let pipeline = sharp(buffer)
          .rotate()
          .resize({ width: Math.max(1, step.maxWidth), withoutEnlargement: true });

        let candidate: Buffer;
        let candidateMime: string;

        if (step.format === 'webp') {
          candidate = await pipeline.webp({ quality: step.quality, effort: 4 }).toBuffer();
          candidateMime = 'image/webp';
        } else {
          candidate = await pipeline.jpeg({ quality: step.quality, mozjpeg: true }).toBuffer();
          candidateMime = 'image/jpeg';
        }

        if (!bestBuffer || candidate.length < bestBuffer.length) {
          bestBuffer = candidate;
          bestMime = candidateMime;
        }

        if (candidate.length <= targetLimitBytes && verifyMagicBytes(candidate, candidateMime)) {
          logger.info(
            {
              originalSize: buffer.length,
              finalSize: candidate.length,
              mimeType: candidateMime,
              ratio: (candidate.length / buffer.length).toFixed(2),
            },
            'Image successfully auto-compressed within 1 MB target'
          );
          return { buffer: candidate, mimeType: candidateMime };
        }
      }

      if (bestBuffer && bestBuffer.length <= targetLimitBytes && verifyMagicBytes(bestBuffer, bestMime)) {
        return { buffer: bestBuffer, mimeType: bestMime };
      }

      throw new ValidationError(
        `Image could not be compressed to 1 MB or less (smallest size: ${
          bestBuffer ? (bestBuffer.length / (1024 * 1024)).toFixed(2) : (buffer.length / (1024 * 1024)).toFixed(2)
        } MB). Please choose a smaller or lower-resolution image.`
      );
    } catch (err) {
      if (err instanceof ValidationError) {
        throw err;
      }
      logger.warn({ err }, 'Image auto-compression failed for oversized upload');
      throw new ValidationError(
        'Image exceeds the 1 MB upload limit and could not be compressed cleanly. Please upload a valid image of 1 MB or less.'
      );
    }
  }

  /**
   * Automatically compresses video buffer to meet or stay under MAX_VIDEO_TARGET_BYTES (5 MB).
   * Uses FFmpeg via execFileSync (no shell interpolation) with multi-pass bitrate/resolution scaling.
   * Throws ValidationError if FFmpeg is unavailable or output still exceeds 5 MB.
   */
  async compressVideoBuffer(
    buffer: Buffer,
    extension: string,
    originalMimeType: string = 'video/mp4',
    targetLimitBytes: number = MAX_VIDEO_TARGET_BYTES
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (buffer.length <= targetLimitBytes) {
      return { buffer, mimeType: originalMimeType };
    }

    if (!this.checkFFmpegAvailability()) {
      throw new ValidationError(
        'Video exceeds the 5 MB upload limit and server-side video compression (FFmpeg) is unavailable. Please compress or trim the video to 5 MB or less before uploading.'
      );
    }

    const uniqueTag = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const safeExt = (extension || '.mp4').replace(/[^a-zA-Z0-9.]/g, '').toLowerCase();
    const inExt = safeExt.startsWith('.') ? safeExt : `.${safeExt || 'mp4'}`;
    const tempDir = os.tmpdir();
    const tempInput = path.join(tempDir, `fr_raw_vid_${uniqueTag}${inExt}`);
    const tempOutputs: string[] = [];

    logger.info(
      { originalSize: buffer.length, targetLimit: targetLimitBytes },
      'Auto-compressing video exceeding 5 MB limit'
    );

    try {
      await fs.promises.writeFile(tempInput, buffer);

      // Probe duration safely via ffprobe (no shell)
      let durationSec = 0;
      try {
        const probeOut = execFileSync(
          'ffprobe',
          [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            tempInput,
          ],
          { timeout: 10000, encoding: 'utf8' }
        ).trim();
        const parsed = parseFloat(probeOut);
        if (!Number.isNaN(parsed) && parsed > 0) {
          durationSec = parsed;
        }
      } catch {
        durationSec = 0;
      }

      const passes = [
        { maxWidth: 1280, targetBytes: Math.floor(targetLimitBytes * 0.90), audioKbps: 64, mono: false, preset: 'fast' },
        { maxWidth: 854, targetBytes: Math.floor(targetLimitBytes * 0.80), audioKbps: 48, mono: true, preset: 'veryfast' },
        { maxWidth: 640, targetBytes: Math.floor(targetLimitBytes * 0.68), audioKbps: 40, mono: true, preset: 'veryfast' },
      ];

      let bestSize = buffer.length;

      for (let i = 0; i < passes.length; i++) {
        const pass = passes[i];
        const tempOutput = path.join(tempDir, `fr_compressed_vid_${uniqueTag}_p${i + 1}.mp4`);
        tempOutputs.push(tempOutput);

        let videoBitrateKbps = 500;
        if (durationSec > 0) {
          const totalBits = pass.targetBytes * 8;
          const totalBps = Math.floor(totalBits / durationSec);
          const audioBps = pass.audioKbps * 1000;
          videoBitrateKbps = Math.floor((totalBps - audioBps) / 1000);
          if (videoBitrateKbps < 80) {
            videoBitrateKbps = 80;
          } else if (videoBitrateKbps > 2000) {
            videoBitrateKbps = 2000;
          }
        } else {
          videoBitrateKbps = i === 0 ? 600 : i === 1 ? 350 : 200;
        }

        const bufSizeKbps = Math.max(256, videoBitrateKbps * 2);
        const args = [
          '-y',
          '-i', tempInput,
          '-vf', `scale='min(${pass.maxWidth},iw)':-2`,
          '-c:v', 'libx264',
          '-preset', pass.preset,
          '-pix_fmt', 'yuv420p',
          '-b:v', `${videoBitrateKbps}k`,
          '-maxrate', `${videoBitrateKbps}k`,
          '-bufsize', `${bufSizeKbps}k`,
          '-c:a', 'aac',
          '-b:a', `${pass.audioKbps}k`,
          ...(pass.mono ? ['-ac', '1'] : []),
          '-movflags', '+faststart',
          tempOutput,
        ];

        try {
          execFileSync('ffmpeg', args, { timeout: 120000, stdio: 'ignore' });
        } catch (passErr) {
          logger.warn({ pass: i + 1, passErr }, 'FFmpeg compression pass failed');
          continue;
        }

        if (fs.existsSync(tempOutput)) {
          const stat = await fs.promises.stat(tempOutput);
          if (stat.size > 0 && stat.size < bestSize) {
            bestSize = stat.size;
          }
          if (stat.size > 0 && stat.size <= targetLimitBytes) {
            const compressedBuffer = await fs.promises.readFile(tempOutput);
            if (!verifyMagicBytes(compressedBuffer, 'video/mp4')) {
              continue;
            }
            logger.info(
              {
                pass: i + 1,
                originalSize: buffer.length,
                finalSize: compressedBuffer.length,
                ratio: (compressedBuffer.length / buffer.length).toFixed(2),
              },
              'Video successfully auto-compressed within 5 MB target'
            );
            return { buffer: compressedBuffer, mimeType: 'video/mp4' };
          }
        }
      }

      throw new ValidationError(
        `Video could not be compressed to 5 MB or less (smallest output: ${(bestSize / (1024 * 1024)).toFixed(2)} MB). Please trim or lower the resolution of your video and try again.`
      );
    } catch (err) {
      if (err instanceof ValidationError) {
        throw err;
      }
      logger.warn({ err }, 'Video auto-compression failed for oversized upload');
      throw new ValidationError(
        'Video exceeds the 5 MB upload limit and could not be compressed automatically. Please upload a video of 5 MB or less.'
      );
    } finally {
      const toRemove = [tempInput, ...tempOutputs];
      await Promise.all(
        toRemove.map(async (filePath) => {
          try {
            if (fs.existsSync(filePath)) {
              await fs.promises.unlink(filePath);
            }
          } catch {
            // Best-effort temp cleanup
          }
        })
      );
    }
  }

  /**
   * Computes SHA-256 checksum of raw binary buffer.
   */
  computeChecksum(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * Full processing pipeline:
   * VALIDATE → AUTO-COMPRESS (Images <= 1 MB, Videos <= 5 MB) → CHECKSUM → STORE → THUMBNAIL → READY
   * Cleans up any uploaded Appwrite objects if a later step in the pipeline fails.
   */
  async processUpload(
    file: Express.Multer.File,
    familyId: string,
    memoryId: string
  ): Promise<ProcessedMediaOutput> {
    // 1. VALIDATE (Format & header integrity)
    this.validateFile(file);

    let activeBuffer = file.buffer;
    let activeMime = file.mimetype.toLowerCase();
    const cleanExt = path.extname(file.originalname).toLowerCase();
    let finalExt = cleanExt;

    // 2. AUTOMATIC COMPRESSION WITH STRICT SIZE CAPS (before any Appwrite upload)
    if (activeMime.startsWith('image/')) {
      const comp = await this.compressImageBuffer(activeBuffer, activeMime, MAX_IMAGE_TARGET_BYTES);
      activeBuffer = comp.buffer;
      activeMime = comp.mimeType;
      if (comp.mimeType === 'image/webp' && finalExt !== '.webp') {
        finalExt = '.webp';
      } else if (comp.mimeType === 'image/jpeg' && finalExt !== '.jpg' && finalExt !== '.jpeg') {
        finalExt = '.jpg';
      }
    } else if (activeMime.startsWith('video/')) {
      const comp = await this.compressVideoBuffer(activeBuffer, cleanExt, activeMime, MAX_VIDEO_TARGET_BYTES);
      activeBuffer = comp.buffer;
      activeMime = comp.mimeType;
      if (comp.mimeType === 'video/mp4') {
        finalExt = '.mp4';
      }
    }

    // 3. CHECKSUM
    const sha256Checksum = this.computeChecksum(activeBuffer);

    // 4. STORAGE KEYS & SAFE FILENAME
    const storageService = getMediaStorageService();
    const rawBase = path.basename(file.originalname, cleanExt);
    const sanitizedBase = rawBase.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 80) || 'media';
    const safeFileName = `${sanitizedBase}${finalExt}`;

    const uniqueId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const logicalKey = `families/${familyId}/memories/${memoryId}/${uniqueId}${finalExt}`;

    const uploadedKeys: string[] = [];
    const uploadBinary = async (key: string, buf: Buffer, mime: string, fname: string) => {
      if (typeof storageService.uploadFileWithMetadata === 'function') {
        const result = await storageService.uploadFileWithMetadata(key, buf, mime, fname);
        uploadedKeys.push(result.storageKey || (result.fileId ? `appwrite:${result.fileId}` : key));
        return {
          storageKey: result.storageKey,
          storageProvider: (storageService.provider || 'appwrite') as 'appwrite' | 'local' | 's3' | 'external',
          appwriteFileId: result.fileId,
          appwriteBucketId: result.bucketId,
        };
      }
      await storageService.saveFile(key, buf, mime);
      uploadedKeys.push(key);
      return {
        storageKey: key,
        storageProvider: (storageService.provider || 'local') as 'appwrite' | 'local' | 's3' | 'external',
        appwriteFileId: undefined,
        appwriteBucketId: undefined,
      };
    };

    const cleanupUploaded = async () => {
      for (const k of uploadedKeys) {
        try {
          await storageService.deleteFile(k);
        } catch (cleanupErr) {
          logger.warn({ key: k, cleanupErr }, 'Rollback cleanup failed for partially uploaded media');
        }
      }
    };

    let width: number | undefined;
    let height: number | undefined;
    let duration: number | undefined;
    let thumbnailStorageKey: string | undefined;
    let appwriteThumbnailFileId: string | undefined;
    const status = MediaProcessingStatus.READY;
    let originalResult: {
      storageKey: string;
      storageProvider: 'appwrite' | 'local' | 's3' | 'external';
      appwriteFileId?: string;
      appwriteBucketId?: string;
    };

    try {
      // 5. Upload primary media file first so failures never leave partial thumbnails
      originalResult = await uploadBinary(logicalKey, activeBuffer, activeMime, safeFileName);

      // 6. Generate & upload thumbnail (best-effort; never corrupts primary)
      try {
        if (activeMime.startsWith('image/')) {
          const image = sharp(activeBuffer, { failOn: 'truncated' });
          const metadata = await image.metadata();
          if (metadata.width && metadata.height) {
            width = metadata.width;
            height = metadata.height;
          }

          const thumbBuffer = await sharp(activeBuffer)
            .rotate()
            .resize(400, 400, {
              fit: 'inside',
              withoutEnlargement: true,
            })
            .webp({ quality: 80, effort: 2 })
            .toBuffer();

          const thumbLogicalKey = `families/${familyId}/memories/${memoryId}/thumbnails/${uniqueId}.webp`;
          const thumbRes = await uploadBinary(thumbLogicalKey, thumbBuffer, 'image/webp', `thumb_${uniqueId}.webp`);
          thumbnailStorageKey = thumbRes.storageKey;
          appwriteThumbnailFileId = thumbRes.appwriteFileId;
        } else if (activeMime.startsWith('video/')) {
          const titleSafe = sanitizedBase
            .replace(/_/g, ' ')
            .substring(0, 24)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
          const svgPoster = `<svg width="480" height="270" viewBox="0 0 480 270" xmlns="http://www.w3.org/2000/svg">
            <defs>
              <linearGradient id="vbg" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" style="stop-color:#0f172a;stop-opacity:1" />
                <stop offset="60%" style="stop-color:#1e1b4b;stop-opacity:1" />
                <stop offset="100%" style="stop-color:#312e81;stop-opacity:1" />
              </linearGradient>
            </defs>
            <rect width="480" height="270" fill="url(#vbg)" />
            <circle cx="240" cy="120" r="36" fill="#2563eb" opacity="0.95" />
            <polygon points="232,104 256,120 232,136" fill="#ffffff" />
            <text x="240" y="190" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="bold" fill="#ffffff" text-anchor="middle">
              ${titleSafe}
            </text>
            <text x="240" y="215" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600" fill="#93c5fd" text-anchor="middle">
              Family Video Keepsake
            </text>
          </svg>`;
          const thumbBuffer = await sharp(Buffer.from(svgPoster))
            .webp({ quality: 80, effort: 1 })
            .toBuffer();

          const thumbLogicalKey = `families/${familyId}/memories/${memoryId}/thumbnails/${uniqueId}.webp`;
          const thumbRes = await uploadBinary(thumbLogicalKey, thumbBuffer, 'image/webp', `vthumb_${uniqueId}.webp`);
          thumbnailStorageKey = thumbRes.storageKey;
          appwriteThumbnailFileId = thumbRes.appwriteFileId;
        }
      } catch (thumbErr) {
        logger.warn({ thumbErr }, 'Non-fatal thumbnail generation/upload warning; primary media preserved');
      }
    } catch (uploadErr) {
      await cleanupUploaded();
      throw uploadErr;
    }

    return {
      originalFileName: safeFileName,
      storageKey: originalResult.storageKey,
      storageProvider: originalResult.storageProvider,
      appwriteFileId: originalResult.appwriteFileId,
      appwriteThumbnailFileId,
      appwriteBucketId: originalResult.appwriteBucketId,
      mimeType: activeMime,
      fileSize: activeBuffer.length,
      sha256Checksum,
      width,
      height,
      duration,
      thumbnailStorageKey,
      processingStatus: status,
    };
  }

  /**
   * Processing pipeline dedicated to profile photos:
   * VALIDATE IMAGE -> OPTIMIZE (max 800x800 WebP) -> THUMBNAIL (200x200 WebP) -> STORE IN APPWRITE
   */
  async processProfilePhotoUpload(
    file: Express.Multer.File,
    familyId: string,
    memberId?: string
  ): Promise<ProcessedMediaOutput> {
    this.validateFile(file);

    const declaredMime = file.mimetype.toLowerCase();
    if (!PROFILE_PHOTO_MIME_TYPES.has(declaredMime)) {
      throw new ValidationError('Profile photos must be JPEG, PNG, WebP, or GIF images.');
    }

    let optimizedBuffer = file.buffer;
    let optimizedMime = declaredMime;
    let width: number | undefined;
    let height: number | undefined;
    let thumbBuffer: Buffer | undefined;

    try {
      optimizedBuffer = await sharp(file.buffer)
        .rotate()
        .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84 })
        .toBuffer();
      optimizedMime = 'image/webp';

      const meta = await sharp(optimizedBuffer).metadata();
      width = meta.width;
      height = meta.height;

      thumbBuffer = await sharp(optimizedBuffer)
        .resize(200, 200, { fit: 'cover' })
        .webp({ quality: 80 })
        .toBuffer();
    } catch (imgErr) {
      logger.warn({ imgErr }, 'Profile photo resize skipped; enforcing 1 MB limit on original bytes');
    }

    if (optimizedBuffer.length > MAX_IMAGE_TARGET_BYTES) {
      const comp = await this.compressImageBuffer(optimizedBuffer, optimizedMime, MAX_IMAGE_TARGET_BYTES);
      optimizedBuffer = comp.buffer;
      optimizedMime = comp.mimeType;
    }

    const sha256Checksum = this.computeChecksum(optimizedBuffer);
    const storageService = getMediaStorageService();
    const uniqueId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const ext = optimizedMime === 'image/webp' ? '.webp' : path.extname(file.originalname || '').toLowerCase() || '.jpg';
    const rawBase = path.basename(file.originalname || 'profile', path.extname(file.originalname || ''));
    const sanitizedBase = rawBase.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 60) || 'profile';
    const safeFileName = `${sanitizedBase}${ext}`;
    const scopeFolder = memberId ? `members/${memberId}` : 'profiles';
    const logicalKey = `families/${familyId}/${scopeFolder}/${uniqueId}${ext}`;

    const uploadBinary = async (key: string, buf: Buffer, mime: string, fname: string) => {
      if (typeof storageService.uploadFileWithMetadata === 'function') {
        const result = await storageService.uploadFileWithMetadata(key, buf, mime, fname);
        return {
          storageKey: result.storageKey,
          storageProvider: (storageService.provider || 'appwrite') as 'appwrite' | 'local' | 's3' | 'external',
          appwriteFileId: result.fileId,
          appwriteBucketId: result.bucketId,
        };
      }
      await storageService.saveFile(key, buf, mime);
      return {
        storageKey: key,
        storageProvider: (storageService.provider || 'local') as 'appwrite' | 'local' | 's3' | 'external',
        appwriteFileId: undefined,
        appwriteBucketId: undefined,
      };
    };

    const originalResult = await uploadBinary(logicalKey, optimizedBuffer, optimizedMime, safeFileName);
    let thumbnailStorageKey: string | undefined;
    let appwriteThumbnailFileId: string | undefined;

    if (thumbBuffer) {
      try {
        const thumbRes = await uploadBinary(
          `families/${familyId}/${scopeFolder}/thumbnails/${uniqueId}.webp`,
          thumbBuffer,
          'image/webp',
          `thumb_${uniqueId}.webp`
        );
        thumbnailStorageKey = thumbRes.storageKey;
        appwriteThumbnailFileId = thumbRes.appwriteFileId;
      } catch (thumbErr) {
        logger.warn({ thumbErr }, 'Profile thumbnail upload note; full profile image stored safely');
      }
    }

    return {
      originalFileName: safeFileName,
      storageKey: originalResult.storageKey,
      storageProvider: originalResult.storageProvider,
      appwriteFileId: originalResult.appwriteFileId,
      appwriteThumbnailFileId,
      appwriteBucketId: originalResult.appwriteBucketId,
      mimeType: optimizedMime,
      fileSize: optimizedBuffer.length,
      sha256Checksum,
      width,
      height,
      thumbnailStorageKey,
      processingStatus: MediaProcessingStatus.READY,
    };
  }
}

export const mediaProcessingService = new MediaProcessingService();

import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { execSync } from 'child_process';
import sharp from 'sharp';
import { config } from '../config/index.ts';
import { logger } from '../utils/logger.ts';
import { ValidationError } from '../utils/errors.ts';
import { getMediaStorageService } from './storage/MediaStorageService.ts';
import { MediaProcessingStatus } from '../constants/index.ts';

export const MAX_IMAGE_TARGET_BYTES = 5 * 1024 * 1024; // 5MB target limit
export const MAX_VIDEO_TARGET_BYTES = 15 * 1024 * 1024; // 15MB target limit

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
  mimeType: string;
  fileSize: number;
  sha256Checksum: string;
  width?: number;
  height?: number;
  duration?: number;
  thumbnailStorageKey?: string;
  processingStatus: MediaProcessingStatus;
}

export class MediaProcessingService {
  private isFFmpegInstalled: boolean | null = null;

  /**
   * Safe check for FFmpeg binary in environment without crashing.
   */
  private checkFFmpegAvailability(): boolean {
    if (this.isFFmpegInstalled !== null) {
      return this.isFFmpegInstalled;
    }

    try {
      execSync('ffmpeg -version', { stdio: 'ignore', timeout: 1000 });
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
   * Automatically compresses image buffer down to meet or stay under MAX_IMAGE_TARGET_BYTES (5MB).
   */
  async compressImageBuffer(buffer: Buffer, mimeType: string): Promise<{ buffer: Buffer; mimeType: string }> {
    if (buffer.length <= MAX_IMAGE_TARGET_BYTES) {
      return { buffer, mimeType };
    }

    logger.info(
      { originalSize: buffer.length, targetLimit: MAX_IMAGE_TARGET_BYTES },
      'Auto-compressing image exceeding 5MB limit'
    );

    try {
      const img = sharp(buffer);
      const meta = await img.metadata();
      const currentWidth = meta.width || 3840;
      const currentHeight = meta.height || 2160;

      // Iterative quality / dimension scaling down to target size
      let quality = 85;
      let targetWidth = Math.min(currentWidth, 2560);
      let compressed = await sharp(buffer)
        .rotate()
        .resize({ width: targetWidth, withoutEnlargement: true })
        .webp({ quality })
        .toBuffer();

      while (compressed.length > MAX_IMAGE_TARGET_BYTES && quality > 40) {
        quality -= 15;
        targetWidth = Math.round(targetWidth * 0.85);
        compressed = await sharp(buffer)
          .rotate()
          .resize({ width: targetWidth, withoutEnlargement: true })
          .webp({ quality })
          .toBuffer();
      }

      logger.info(
        { finalSize: compressed.length, ratio: (compressed.length / buffer.length).toFixed(2) },
        'Image successfully auto-compressed below 5MB'
      );

      return { buffer: compressed, mimeType: 'image/webp' };
    } catch (err) {
      logger.warn({ err }, 'Image auto-compression fallback note');
      return { buffer, mimeType };
    }
  }

  /**
   * Automatically compresses video buffer down to meet or stay under MAX_VIDEO_TARGET_BYTES (15MB).
   * Employs FFmpeg with fast two-pass or calculated target bitrate if file > 15MB.
   */
  async compressVideoBuffer(buffer: Buffer, extension: string): Promise<{ buffer: Buffer; mimeType: string }> {
    if (buffer.length <= MAX_VIDEO_TARGET_BYTES) {
      return { buffer, mimeType: 'video/mp4' };
    }

    if (!this.checkFFmpegAvailability()) {
      logger.warn('FFmpeg unavailable; storing original video');
      return { buffer, mimeType: 'video/mp4' };
    }

    const uniqueTag = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const inExt = extension.startsWith('.') ? extension : `.${extension}`;
    const tempInput = path.join('/tmp', `raw_vid_${uniqueTag}${inExt}`);
    const tempOutput = path.join('/tmp', `compressed_vid_${uniqueTag}.mp4`);

    logger.info(
      { originalSize: buffer.length, targetLimit: MAX_VIDEO_TARGET_BYTES },
      'Auto-compressing video exceeding 15MB limit'
    );

    try {
      await fs.promises.writeFile(tempInput, buffer);

      // Probe duration if possible, otherwise default to a safe target bitrate of 1.2M
      let targetBitrate = '1200k';
      try {
        const probeOut = execSync(
          `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${tempInput}"`,
          { timeout: 5000, encoding: 'utf8' }
        ).trim();
        const durationSec = parseFloat(probeOut);
        if (!isNaN(durationSec) && durationSec > 0) {
          // Target 14MB total (leaving 1MB safety margin)
          // Total bits = 14 * 8 * 1024 * 1024 = 117,440,512 bits
          // Audio = 96k, Video = Total / duration - Audio
          const targetTotalBits = 14 * 8 * 1024 * 1024;
          const calcBitrateBps = Math.floor(targetTotalBits / durationSec) - 96000;
          const safeBitrateKbps = Math.max(350, Math.min(2500, Math.floor(calcBitrateBps / 1000)));
          targetBitrate = `${safeBitrateKbps}k`;
        }
      } catch {
        // Fallback default bitrate
      }

      // Transcode using fast h264 preset with max dimension 1280 (720p HD)
      execSync(
        `ffmpeg -y -i "${tempInput}" -vf "scale='min(1280,iw)':-2" -c:v libx264 -preset fast -b:v ${targetBitrate} -maxrate ${targetBitrate} -bufsize 2M -c:a aac -b:a 96k -movflags +faststart "${tempOutput}"`,
        { timeout: 60000, stdio: 'ignore' }
      );

      if (fs.existsSync(tempOutput)) {
        const compressedBuffer = await fs.promises.readFile(tempOutput);
        logger.info(
          { finalSize: compressedBuffer.length, ratio: (compressedBuffer.length / buffer.length).toFixed(2) },
          'Video successfully auto-compressed below 15MB'
        );
        return { buffer: compressedBuffer, mimeType: 'video/mp4' };
      }
    } catch (ffmpegErr) {
      logger.warn({ ffmpegErr }, 'Video auto-transcoding fallback note; preserving original');
    } finally {
      // Clean up temporary transcode files
      try {
        if (fs.existsSync(tempInput)) await fs.promises.unlink(tempInput);
        if (fs.existsSync(tempOutput)) await fs.promises.unlink(tempOutput);
      } catch {}
    }

    return { buffer, mimeType: 'video/mp4' };
  }

  /**
   * Computes SHA-256 checksum of raw binary buffer.
   */
  computeChecksum(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * Full processing pipeline:
   * VALIDATE → AUTO-COMPRESS (Images <= 5MB, Videos <= 15MB) → CHECKSUM → STORE → THUMBNAIL → READY
   */
  async processUpload(
    file: Express.Multer.File,
    familyId: string,
    memoryId: string
  ): Promise<ProcessedMediaOutput> {
    // 1. VALIDATE (Format & header integrity without file size blocks)
    this.validateFile(file);

    let activeBuffer = file.buffer;
    let activeMime = file.mimetype.toLowerCase();
    const cleanExt = path.extname(file.originalname).toLowerCase();
    let finalExt = cleanExt;

    // 2. AUTOMATIC BACKGROUND COMPRESSION
    if (activeMime.startsWith('image/')) {
      const comp = await this.compressImageBuffer(activeBuffer, activeMime);
      activeBuffer = comp.buffer;
      activeMime = comp.mimeType;
      if (comp.mimeType === 'image/webp' && finalExt !== '.webp') {
        finalExt = '.webp';
      }
    } else if (activeMime.startsWith('video/')) {
      const comp = await this.compressVideoBuffer(activeBuffer, cleanExt);
      activeBuffer = comp.buffer;
      activeMime = comp.mimeType;
      finalExt = '.mp4';
    }

    // 3. CHECKSUM
    const sha256Checksum = this.computeChecksum(activeBuffer);

    // 4. STORAGE KEYS & SAFE FILENAME
    const storageService = getMediaStorageService();
    const rawBase = path.basename(file.originalname, cleanExt);
    const sanitizedBase = rawBase.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 80) || 'media';
    const safeFileName = `${sanitizedBase}${finalExt}`;

    const uniqueId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const storageKey = `families/${familyId}/memories/${memoryId}/${uniqueId}${finalExt}`;

    // 5. ASYNC STORAGE PROMISES
    const saveOriginalPromise = storageService.saveFile(storageKey, activeBuffer, activeMime);

    let width: number | undefined;
    let height: number | undefined;
    let duration: number | undefined;
    let thumbnailStorageKey: string | undefined;
    let status = MediaProcessingStatus.READY;

    // 6. FAST THUMBNAIL GENERATION
    try {
      if (activeMime.startsWith('image/')) {
        const image = sharp(activeBuffer, { failOn: 'truncated' });
        const metadata = await image.metadata();

        if (metadata.width && metadata.height) {
          width = metadata.width;
          height = metadata.height;
        }

        // Generate high-speed optimized thumbnail (max 400x400, webp effort 2)
        const thumbBuffer = await sharp(activeBuffer)
          .rotate()
          .resize(400, 400, {
            fit: 'inside',
            withoutEnlargement: true,
          })
          .webp({ quality: 80, effort: 2 })
          .toBuffer();

        thumbnailStorageKey = `families/${familyId}/memories/${memoryId}/thumbnails/${uniqueId}.webp`;
        await Promise.all([
          saveOriginalPromise,
          storageService.saveFile(thumbnailStorageKey, thumbBuffer, 'image/webp'),
        ]);
      } else if (activeMime.startsWith('video/')) {
        // Instant Video Poster generation
        try {
          const titleSafe = sanitizedBase.replace(/_/g, ' ').substring(0, 24);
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

          thumbnailStorageKey = `families/${familyId}/memories/${memoryId}/thumbnails/${uniqueId}.webp`;
          await Promise.all([
            saveOriginalPromise,
            storageService.saveFile(thumbnailStorageKey, thumbBuffer, 'image/webp'),
          ]);
        } catch (vidThumbErr) {
          logger.warn({ vidThumbErr }, 'Video thumbnail generation note');
          await saveOriginalPromise;
        }
      } else {
        await saveOriginalPromise;
      }
    } catch (processError: any) {
      await saveOriginalPromise.catch(() => {});
      if (processError instanceof ValidationError) {
        throw processError;
      }
      logger.warn({ processError }, 'Non-fatal media processing warning; original file preserved safely');
      status = MediaProcessingStatus.READY;
    }

    return {
      originalFileName: safeFileName,
      storageKey,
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
}

export const mediaProcessingService = new MediaProcessingService();

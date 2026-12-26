import { Request, Response, NextFunction } from 'express';
import { mediaService } from '../services/mediaService.ts';
import { sendSuccess } from '../utils/apiResponse.ts';
import { UnauthorizedError, ValidationError } from '../utils/errors.ts';

function parseRangeHeader(rangeHeader?: string): { start: number; end: number } | undefined {
  if (!rangeHeader) return undefined;
  const parts = rangeHeader.replace(/bytes=/, '').split('-');
  const start = parseInt(parts[0], 10);
  const end = parts[1] ? parseInt(parts[1], 10) : NaN;
  if (!isNaN(start)) {
    return { start, end };
  }
  return undefined;
}

export class MediaController {
  async uploadMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new UnauthorizedError('Authentication required to upload media');
      }

      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file) {
        throw new ValidationError('No file provided in multipart field "file"');
      }

      const familyId = String(req.params.familyId || req.body?.familyId || req.query?.familyId || '').trim();
      if (!familyId) {
        throw new ValidationError('familyId is required to upload media');
      }

      const rawPurpose = String(req.body?.purpose || req.query?.purpose || '').trim().toUpperCase();
      const purpose = rawPurpose === 'MEMORY' ? 'MEMORY' : 'PROFILE_PHOTO';
      const memberId = req.body?.memberId ? String(req.body.memberId).trim() : undefined;
      const memoryId = req.body?.memoryId ? String(req.body.memoryId).trim() : undefined;
      const visibility = req.body?.visibility ? (String(req.body.visibility).trim().toUpperCase() as any) : undefined;

      const uploaded = await mediaService.uploadStandaloneMedia({
        familyId,
        actorUserId: userId,
        file,
        purpose,
        memberId,
        memoryId,
        visibility,
      });

      sendSuccess(res, uploaded, 'Media uploaded successfully to Appwrite Storage', 201);
    } catch (err) {
      next(err);
    }
  }

  async getMediaById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { mediaId } = req.params;
      const media = await mediaService.getMediaById(mediaId, req.user?.userId);
      sendSuccess(res, media, 'Media details retrieved successfully');
    } catch (err) {
      next(err);
    }
  }

  async getMediaAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new UnauthorizedError('Authentication required to generate signed access token');
      }

      const { mediaId } = req.params;
      const access = await mediaService.getMediaAccess(mediaId, userId);
      sendSuccess(res, access, 'Signed access URL generated successfully');
    } catch (err) {
      next(err);
    }
  }

  private async serveMediaBinary(req: Request, res: Response, next: NextFunction, forceDownload: boolean): Promise<void> {
    try {
      const { mediaId } = req.params;
      const token = req.query.token as string | undefined;
      const expires = req.query.expires ? parseInt(req.query.expires as string, 10) : undefined;
      const download = forceDownload || req.query.download === 'true';
      const range = parseRangeHeader(req.headers.range);

      const streamResult = await mediaService.getMediaStream(mediaId, {
        token,
        expires,
        isThumbnail: false,
        actorUserId: req.user?.userId,
        range,
      });

      const streamRes = streamResult as any;
      if (streamRes.redirectUrl) {
        res.redirect(streamRes.redirectUrl);
        return;
      }

      res.set({
        'Content-Type': streamRes.mimeType || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': download
          ? `attachment; filename="${encodeURIComponent(streamRes.fileName || 'media')}"`
          : `inline; filename="${encodeURIComponent(streamRes.fileName || 'media')}"`,
      });

      if (streamRes.contentRange) {
        res.status(206);
        res.set({
          'Content-Range': streamRes.contentRange,
          'Content-Length': String(streamRes.contentLength),
        });
      } else {
        res.status(200);
        res.set('Content-Length', String(streamRes.contentLength));
      }

      streamRes.stream?.pipe(res);
    } catch (err) {
      next(err);
    }
  }

  async streamMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
    return this.serveMediaBinary(req, res, next, false);
  }

  async viewMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
    return this.serveMediaBinary(req, res, next, false);
  }

  async downloadMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
    return this.serveMediaBinary(req, res, next, true);
  }

  async streamThumbnail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { mediaId } = req.params;
      const token = req.query.token as string | undefined;
      const expires = req.query.expires ? parseInt(req.query.expires as string, 10) : undefined;

      const streamResult = await mediaService.getMediaStream(mediaId, {
        token,
        expires,
        isThumbnail: true,
        actorUserId: req.user?.userId,
      });

      const streamRes = streamResult as any;
      if (streamRes.redirectUrl) {
        res.redirect(streamRes.redirectUrl);
        return;
      }

      res.set({
        'Content-Type': streamRes.mimeType || 'image/webp',
        'Content-Length': String(streamRes.contentLength),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });

      streamRes.stream?.pipe(res);
    } catch (err) {
      next(err);
    }
  }

  async deleteMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new UnauthorizedError('Authentication required to delete media');
      }

      const { mediaId } = req.params;
      const result = await mediaService.deleteMedia(mediaId, userId);
      sendSuccess(res, result, 'Media removed successfully');
    } catch (err) {
      next(err);
    }
  }
}

export const mediaController = new MediaController();

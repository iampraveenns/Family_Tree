import { Router } from 'express';
import multer from 'multer';
import { mediaController } from '../controllers/mediaController.ts';
import { requireAuthentication, authenticate } from '../middleware/auth.ts';
import { config } from '../config/index.ts';
import { ValidationError } from '../utils/errors.ts';

const ALLOWED_MEDIA_MIME_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/tiff',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/ogg',
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/ogg', 'audio/mp4', 'audio/aac', 'audio/webm', 'audio/x-m4a',
  'application/pdf', 'text/plain', 'text/markdown',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.MAX_FILE_SIZE_BYTES || 1073741824,
  },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MEDIA_MIME_TYPES.has(file.mimetype.toLowerCase())) {
      cb(null, true);
    } else {
      cb(new ValidationError(`Unsupported file type (${file.mimetype}).`));
    }
  },
});

const router = Router({ mergeParams: true });

// Authenticated multipart upload (works at /api/media/upload and /api/families/:familyId/media/upload)
router.post('/upload', requireAuthentication, upload.single('file') as any, (req, res, next) => {
  mediaController.uploadMedia(req, res, next);
});

// Stream, view, download, and thumbnail endpoints: require either a valid signed token or active authenticated user session
router.get('/:mediaId/view', authenticate, (req, res, next) => {
  mediaController.viewMedia(req, res, next);
});

router.get('/:mediaId/download', authenticate, (req, res, next) => {
  mediaController.downloadMedia(req, res, next);
});

router.get('/:mediaId/stream', authenticate, (req, res, next) => {
  mediaController.streamMedia(req, res, next);
});

router.get('/:mediaId/thumbnail', authenticate, (req, res, next) => {
  mediaController.streamThumbnail(req, res, next);
});

// Authenticated metadata & access token generation
router.get('/:mediaId/access', requireAuthentication, (req, res, next) => {
  mediaController.getMediaAccess(req, res, next);
});

router.get('/:mediaId', requireAuthentication, (req, res, next) => {
  mediaController.getMediaById(req, res, next);
});

router.delete('/:mediaId', requireAuthentication, (req, res, next) => {
  mediaController.deleteMedia(req, res, next);
});

export default router;

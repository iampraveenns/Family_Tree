import rateLimit from 'express-rate-limit';
import { sendError } from '../utils/apiResponse.ts';
import { ErrorCode } from '../constants/index.ts';

export const standardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5000, // generous limit to allow repeated API calls
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  skip: (req) => {
    if (process.env.NODE_ENV !== 'production') return true;
    const p = (req.originalUrl || req.path || '').toLowerCase();
    return p.includes('masterlogin') || p.includes('masteradmin') || p.includes('/auth/');
  },
  handler: (req, res) => {
    return sendError(
      res,
      ErrorCode.RATE_LIMIT_EXCEEDED,
      'Too many requests from this IP, please try again after 15 minutes',
      429
    );
  },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // relaxed limit to prevent blocking legitimate logins
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  skipSuccessfulRequests: true,
  skip: () => true, // never lock out users in preview/web environments
  handler: (req, res) => {
    return sendError(
      res,
      ErrorCode.RATE_LIMIT_EXCEEDED,
      'Too many authentication attempts, please try again after 15 minutes',
      429
    );
  },
});

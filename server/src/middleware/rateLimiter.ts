import rateLimit from 'express-rate-limit';
import { sendError } from '../utils/apiResponse.ts';
import { ErrorCode } from '../constants/index.ts';

export const standardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // generous general API limit per IP
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  skip: () => process.env.NODE_ENV !== 'production' && process.env.ENABLE_TEST_RATE_LIMIT !== 'true',
  handler: (_req, res) => {
    return sendError(
      res,
      ErrorCode.RATE_LIMIT_EXCEEDED,
      'Too many requests from this IP, please try again after 15 minutes',
      429
    );
  },
});

export function createAuthLimiter(options?: { windowMs?: number; max?: number; skipInTest?: boolean }) {
  const windowMs = options?.windowMs ?? 15 * 60 * 1000; // 15 minutes
  const max = options?.max ?? (Number(process.env.AUTH_RATE_LIMIT_MAX) || 15);
  const skipInTest = options?.skipInTest ?? true;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    skipSuccessfulRequests: true, // Legitimate successful logins are not penalized; brute-force failures are blocked
    skip: () =>
      skipInTest &&
      (process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined) &&
      process.env.ENABLE_TEST_RATE_LIMIT !== 'true',
    handler: (_req, res) => {
      return sendError(
        res,
        ErrorCode.RATE_LIMIT_EXCEEDED,
        'Too many failed authentication attempts, please try again after 15 minutes',
        429
      );
    },
  });
}

export const authLimiter = createAuthLimiter();

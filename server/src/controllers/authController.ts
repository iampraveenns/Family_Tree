import { Request, Response, NextFunction } from 'express';
import { authService } from '../services/authService.ts';
import { sendSuccess } from '../utils/apiResponse.ts';
import { Role } from '../constants/index.ts';

import { ForbiddenError } from '../utils/errors.ts';

export class AuthController {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async register(_req: Request, _res: Response, next: NextFunction) {
    try {
      throw new ForbiddenError(
        'Public registration is disabled. All Admin and Viewer accounts must be provisioned exclusively by the Master Admin.'
      );
    } catch (error) {
      next(error);
    }
  }

  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const email = req.body?.email || req.body?.identifier || req.body?.viewerCode;
      const { password } = req.body;
      const ip = req.ip || req.socket.remoteAddress;
      const userAgent = req.get('user-agent');

      const result = await authService.login({ email, password, ip, userAgent });
      sendSuccess(res, result, 'Login successful');
    } catch (error) {
      next(error);
    }
  }

  async masterLogin(req: Request, res: Response, next: NextFunction) {
    try {
      let email =
        req.body?.email ??
        req.body?.identifier ??
        req.body?.username ??
        req.body?.adminEmail ??
        (req.query?.email as string) ??
        (req.query?.identifier as string) ??
        (req.query?.username as string) ??
        (req.headers['x-master-email'] as string) ??
        '';
      let password =
        req.body?.password ??
        req.body?.adminPassword ??
        (req.query?.password as string) ??
        (req.headers['x-master-password'] as string) ??
        '';

      // Support HTTP Basic Authentication header if provided
      const authHeader = req.headers.authorization;
      if ((!email || !password) && authHeader && authHeader.startsWith('Basic ')) {
        try {
          const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
          const colonIdx = decoded.indexOf(':');
          if (colonIdx > 0) {
            if (!email) email = decoded.slice(0, colonIdx);
            if (!password) password = decoded.slice(colonIdx + 1);
          }
        } catch {
          // Ignore malformed Basic header
        }
      }

      // If opened directly in a browser without credentials, redirect to the Master Admin Portal UI
      if (
        req.method === 'GET' &&
        !String(email).trim() &&
        !String(password).trim() &&
        req.accepts(['html', 'json']) === 'html'
      ) {
        res.redirect('/access/masteradmin');
        return;
      }

      const ip = req.ip || req.socket.remoteAddress;
      const userAgent = req.get('user-agent');

      const result = await authService.masterLogin({
        email: String(email),
        password: String(password),
        ip,
        userAgent,
      });
      sendSuccess(res, result, 'Master Admin login successful');
    } catch (error) {
      next(error);
    }
  }

  async refresh(req: Request, res: Response, next: NextFunction) {
    try {
      const { refreshToken } = req.body;
      const ip = req.ip || req.socket.remoteAddress;
      const userAgent = req.get('user-agent');

      const result = await authService.refreshToken({ refreshToken, ip, userAgent });
      sendSuccess(res, result, 'Token refreshed successfully');
    } catch (error) {
      next(error);
    }
  }

  async logout(req: Request, res: Response, next: NextFunction) {
    try {
      const { refreshToken } = req.body;
      const userId = req.user?.userId;

      const result = await authService.logout({ refreshToken, userId });
      sendSuccess(res, result, 'Logged out successfully');
    } catch (error) {
      next(error);
    }
  }

  async getMe(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.userId || 'guest';
      const result = await authService.getCurrentUser(userId);
      sendSuccess(res, result, 'Current user profile retrieved');
    } catch (error) {
      next(error);
    }
  }

  async getDemoSession(req: Request, res: Response, next: NextFunction) {
    try {
      if (process.env.NODE_ENV === 'production') {
        throw new ForbiddenError('Demo sessions are disabled in production. Please sign in with valid credentials.');
      }

      const ip = req.ip || req.socket.remoteAddress;
      const userAgent = req.get('user-agent');
      const requestedRole = ((req.query.role as string) || req.body?.role || 'ADMIN').toUpperCase();

      if (requestedRole === 'SUPER_ADMIN' || requestedRole === 'SUPERADMIN') {
        throw new ForbiddenError('Master Admin access requires valid credentials and cannot use demo sessions.');
      }

      const role = requestedRole === 'VIEWER' ? Role.VIEWER : Role.ADMIN;
      const { email } = await authService.ensureDemoUser(role);
      const result = await authService.createDemoSessionForRole(email, role, { ip, userAgent });

      sendSuccess(res, { ...result, role }, `${role} demo session initialized`);
    } catch (error) {
      next(error);
    }
  }

  async getAccessCredentials(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new ForbiddenError('Authentication required');
      }
      const familyTreeId = (req.query.familyTreeId as string) || req.membership?.familyId?.toString();
      const result = await authService.getAccessCredentials(userId, familyTreeId);
      sendSuccess(res, result, 'Access credentials retrieved');
    } catch (error) {
      next(error);
    }
  }

  async updateAccessCredentials(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new ForbiddenError('Authentication required');
      }
      const { currentPassword, adminPassword, viewerPassword, adminCode, viewerCode, familyTreeId } = req.body;
      const result = await authService.updateAccessCredentials(userId, {
        currentPassword,
        adminPassword,
        viewerPassword,
        adminCode,
        viewerCode,
        familyTreeId: familyTreeId || req.membership?.familyId?.toString(),
      });
      sendSuccess(res, result, 'Access credentials updated successfully');
    } catch (error) {
      next(error);
    }
  }
}

export const authController = new AuthController();

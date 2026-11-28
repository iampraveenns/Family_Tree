import { Router } from 'express';
import { authController } from '../controllers/authController.ts';
import { membershipController } from '../controllers/membershipController.ts';
import { authLimiter } from '../middleware/rateLimiter.ts';
import { authenticate, requireAuthentication } from '../middleware/auth.ts';

const router = Router();

router.post('/register', authLimiter, (req, res, next) => authController.register(req, res, next));
router.post('/login', authLimiter, (req, res, next) => authController.login(req, res, next));
router.post('/masterlogin', authLimiter, (req, res, next) => authController.masterLogin(req, res, next));
router.get('/masterlogin', authLimiter, (req, res, next) => authController.masterLogin(req, res, next));
router.post('/masteradmin', authLimiter, (req, res, next) => authController.masterLogin(req, res, next));
router.get('/masteradmin', authLimiter, (req, res, next) => authController.masterLogin(req, res, next));
router.get('/demo-session', authLimiter, (req, res, next) => authController.getDemoSession(req, res, next));
router.post('/demo-session', authLimiter, (req, res, next) => authController.getDemoSession(req, res, next));
router.post('/refresh', authLimiter, (req, res, next) => authController.refresh(req, res, next));
router.post('/logout', authenticate, (req, res, next) => authController.logout(req, res, next));
router.get('/me', authenticate, requireAuthentication, (req, res, next) => authController.getMe(req, res, next));
router.get('/invitations/preview', (req, res, next) => membershipController.previewInvitation(req, res, next));
router.post('/invitations/accept', authenticate, requireAuthentication, (req, res, next) => membershipController.acceptInvitation(req, res, next));
router.get('/access-credentials', authenticate, requireAuthentication, (req, res, next) => authController.getAccessCredentials(req, res, next));
router.put('/access-credentials', authenticate, requireAuthentication, (req, res, next) => authController.updateAccessCredentials(req, res, next));

export default router;

import { Router } from 'express';
import healthRoutes from './healthRoutes.ts';
import authRoutes from './authRoutes.ts';
import familyRoutes from './familyRoutes.ts';
import memoryRoutes from './memoryRoutes.ts';
import mediaRoutes from './mediaRoutes.ts';
import topLevelRoutes from './topLevelRoutes.ts';
import { superAdminRoutes } from './superAdminRoutes.ts';
import { authController } from '../controllers/authController.ts';
import { authLimiter } from '../middleware/rateLimiter.ts';

const apiRouter = Router();

apiRouter.use('/health', healthRoutes);
apiRouter.use('/auth', authRoutes);
apiRouter.all('/access/masteradmin', authLimiter, (req, res, next) =>
  authController.masterLogin(req, res, next)
);
apiRouter.all('/masterlogin', authLimiter, (req, res, next) =>
  authController.masterLogin(req, res, next)
);
apiRouter.use('/families', familyRoutes);
apiRouter.use('/memories', memoryRoutes);
apiRouter.use('/media', mediaRoutes);
apiRouter.use('/super-admin', superAdminRoutes);
apiRouter.use('/master-admin', superAdminRoutes);
apiRouter.use('/', topLevelRoutes);

export default apiRouter;

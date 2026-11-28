import { Router } from 'express';
import { superAdminController } from '../controllers/superAdminController.ts';
import { requireAuthentication, requireSuperAdmin } from '../middleware/auth.ts';

const router = Router();

// Enforce authentication and server-verified SUPER_ADMIN role on all Master Admin routes
router.use(requireAuthentication, requireSuperAdmin);

// Routes for Super Admin SQL customer and family tree management
router.get('/customers', (req, res, next) => {
  superAdminController.getCustomers(req, res, next);
});

router.post('/customers', (req, res, next) => {
  superAdminController.createCustomer(req, res, next);
});

router.put('/customers/:customerId', (req, res, next) => {
  superAdminController.updateCustomer(req, res, next);
});

router.delete('/customers/:customerId', (req, res, next) => {
  superAdminController.deleteCustomer(req, res, next);
});

router.get('/stats', (req, res, next) => {
  superAdminController.getStats(req, res, next);
});

router.get('/account', (req, res, next) => {
  superAdminController.getAccount(req, res, next);
});

router.put('/account', (req, res, next) => {
  superAdminController.updateAccount(req, res, next);
});

router.post('/impersonate', (req, res, next) => {
  superAdminController.impersonateTree(req, res, next);
});

export const superAdminRoutes = router;

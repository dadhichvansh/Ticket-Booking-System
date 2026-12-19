import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { userRateLimit } from '../middleware/rateLimit.js';
import {
  createHoldController,
  getMyHoldController,
  releaseMyHoldController,
} from '../controllers/holds.controller.js';

const holdsRouter = Router();

// Order: token check, then the per-user limit, then the work (05 section 1)
holdsRouter.post('/', requireAuth, userRateLimit, createHoldController);
holdsRouter.get('/me', requireAuth, userRateLimit, getMyHoldController);
holdsRouter.delete('/me', requireAuth, userRateLimit, releaseMyHoldController);

export { holdsRouter };

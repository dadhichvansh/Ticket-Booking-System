import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import {
  createHoldController,
  getMyHoldController,
  releaseMyHoldController,
} from '../controllers/holds.controller.js';

const holdsRouter = Router();

holdsRouter.post('/', requireAuth, createHoldController);
holdsRouter.get('/me', requireAuth, getMyHoldController);
holdsRouter.delete('/me', requireAuth, releaseMyHoldController);

export { holdsRouter };

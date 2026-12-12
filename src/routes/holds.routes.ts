import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { createHoldController } from '../controllers/holds.controller.js';

const holdsRouter = Router();

holdsRouter.post('/', requireAuth, createHoldController);

export { holdsRouter };

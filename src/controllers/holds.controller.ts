import type { Request, Response } from 'express';
import { AppError } from '../errors.js';
import { holdBodySchema, parseOrThrow } from '../utils/validate.js';
import * as holdsService from '../services/holds.service.js';

function userIdOf(req: Request): string {
  const userId = req.user?.id;
  if (!userId) throw new AppError('unauthorized', 'Missing user');
  return userId;
}

export const createHoldController = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = userIdOf(req);
  const { eventId, seatId } = parseOrThrow(holdBodySchema, req.body);
  const { created, hold } = await holdsService.createHold(
    userId,
    eventId,
    seatId,
  );
  // 201 = new hold, 200 = the same user already holds this seat (05 section 7.2)
  res.status(created ? 201 : 200).json({ hold });
};

export const getMyHoldController = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const hold = await holdsService.getMyHold(userIdOf(req));
  res.status(200).json({ hold });
};

export const releaseMyHoldController = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const released = await holdsService.releaseMyHold(userIdOf(req));
  res.status(200).json({ released });
};

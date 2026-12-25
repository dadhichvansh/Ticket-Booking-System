import type { Request, Response } from 'express';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import {
  holdBodySchema,
  idempotencyHeaderSchema,
  parseOrThrow,
} from '../utils/validate.js';
import * as holdsService from '../services/holds.service.js';
import {
  fingerprintOf,
  runIdempotent,
} from '../services/idempotency.service.js';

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
  // Both are checked BEFORE the key is claimed (05 section 7.1)
  const header = parseOrThrow(idempotencyHeaderSchema, {
    'Idempotency-Key': req.header('idempotency-key'),
  });
  const body = parseOrThrow(holdBodySchema, req.body);

  const answer = await runIdempotent(
    {
      userId,
      key: header['Idempotency-Key'],
      endpoint: 'hold',
      fingerprint: fingerprintOf('POST', '/api/holds', body),
      correlationId: req.correlationId,
    },
    async () => {
      const { created, hold } = await holdsService.createHold(
        userId,
        body.eventId,
        body.seatId,
      );
      // 201 = new hold, 200 = the same user already holds this seat (05 section 7.2)
      return {
        status: created ? 201 : 200,
        body: { hold },
      };
    },
  );

  if (answer.replayed) {
    res.set('Idempotent-Replay', 'true');
  } else if (answer.status >= 400) {
    const { error } = answer.body as { error: { code: string } };
    logger.warn({ code: error.code }, 'request rejected');
  }
  res.status(answer.status).json(answer.body);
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

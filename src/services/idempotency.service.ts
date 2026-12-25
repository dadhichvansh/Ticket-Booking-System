import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { AppError, errorBody } from '../errors.js';
import { logger } from '../logger.js';

// Idempotency rules for hold, pay and cancel (05 section 7.1, D-42)

export type Endpoint = 'hold' | 'pay' | 'cancel';
export type Answer = { status: number; body: unknown };
export type IdempotentAnswer = Answer & { replayed: boolean };

export type IdempotentRequest = {
  userId: string;
  key: string;
  endpoint: Endpoint;
  fingerprint: string;
  correlationId: string;
};

type KeyRow = {
  request_fingerprint: string;
  status: 'in_progress' | 'done';
  response_status: number | null;
  response_body: unknown;
};

type Claim =
  | { kind: 'claimed'; id: string }
  | { kind: 'replay'; answer: Answer };

// Hash of method + path + body (05 section 7.1). Pass the validated body,
// so the key order is always the same.
export function fingerprintOf(
  method: string,
  path: string,
  body: unknown,
): string {
  return createHash('sha256')
    .update(JSON.stringify([method, path, body ?? null]))
    .digest('hex');
}

function inProgress(): AppError {
  return new AppError(
    'request_in_progress',
    'This request is still being processed. Retry shortly.',
    1,
  );
}

async function claim(request: IdempotentRequest): Promise<Claim> {
  const { userId, key, endpoint, fingerprint } = request;

  // UNIQUE (user_id, idem_key) lets only one request win
  const inserted = await query<{ id: string }>(
    `INSERT INTO idempotency_keys
       (user_id, idem_key, endpoint, request_fingerprint, status)
     VALUES ($1, $2, $3, $4, 'in_progress')
     ON CONFLICT (user_id, idem_key) DO NOTHING
     RETURNING id`,
    [userId, key, endpoint, fingerprint],
  );
  if (inserted[0]) return { kind: 'claimed', id: inserted[0].id };

  const rows = await query<KeyRow>(
    `SELECT request_fingerprint, status, response_status, response_body
     FROM idempotency_keys
     WHERE user_id = $1 AND idem_key = $2`,
    [userId, key],
  );
  const row = rows[0];
  // Deleted between the two queries (the first request got a 5xx)
  if (!row) throw inProgress();

  if (row.request_fingerprint !== fingerprint) {
    throw new AppError(
      'idempotency_mismatch',
      'This Idempotency-Key was used for a different request',
    );
  }

  if (row.status === 'done') {
    if (row.response_status === null) {
      throw new Error('done idempotency key without a saved status');
    }
    return {
      kind: 'replay',
      answer: { status: row.response_status, body: row.response_body },
    };
  }

  // Take over a crashed request: in_progress for more than 2 minutes (04)
  const taken = await query<{ id: string }>(
    `UPDATE idempotency_keys SET updated_at = now()
     WHERE user_id = $1 AND idem_key = $2 AND status = 'in_progress'
       AND updated_at < now() - interval '2 minutes'
     RETURNING id`,
    [userId, key],
  );
  if (taken[0]) return { kind: 'claimed', id: taken[0].id };

  throw inProgress();
}

// The work is already done here, so a failed save must not change the answer.
// The row stays in_progress and the 2-minute takeover covers it.
async function save(id: string, answer: Answer): Promise<void> {
  try {
    await query(
      `UPDATE idempotency_keys
       SET status = 'done', response_status = $2, response_body = $3,
           updated_at = now()
       WHERE id = $1 AND status = 'in_progress'`,
      [id, answer.status, JSON.stringify(answer.body)],
    );
  } catch (err) {
    logger.error({ err }, 'idempotency: could not save the answer');
  }
}

async function release(id: string): Promise<void> {
  try {
    await query(
      `DELETE FROM idempotency_keys WHERE id = $1 AND status = 'in_progress'`,
      [id],
    );
  } catch (err) {
    logger.error({ err }, 'idempotency: could not delete the claim');
  }
}

export async function runIdempotent(
  request: IdempotentRequest,
  work: () => Promise<Answer>,
): Promise<IdempotentAnswer> {
  const claimed = await claim(request);
  if (claimed.kind === 'replay') return { ...claimed.answer, replayed: true };

  let answer: Answer;
  try {
    answer = await work();
  } catch (err) {
    // A business error below 500 is a final answer and is saved
    if (err instanceof AppError && err.status < 500) {
      answer = {
        status: err.status,
        body: errorBody(err, request.correlationId),
      };
    } else {
      await release(claimed.id);
      throw err;
    }
  }

  if (answer.status >= 500) await release(claimed.id);
  else await save(claimed.id, answer);

  return { ...answer, replayed: false };
}

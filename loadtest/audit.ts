// Audit after a load test or a failure test (04 Step 4, D-31, D-40).
// Run from the repo root, with the app, the mock and Redis running:
//   npm run loadtest:audit
// Optional settings (environment variables): EVENT_ID, BASE_URL, MOCK_PAYMENT_URL, REDIS_URL
//
// Assumes a clean start: the mock was reset and no payments or bookings
// exist from other tests. Exit code 0 = no FAIL, 1 = at least one FAIL.
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { Client as PgClient, QueryResultRow } from 'pg';
import { createClient } from 'redis';

const EVENT_ID = process.env.EVENT_ID ?? '1';
const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const MOCK_URL = process.env.MOCK_PAYMENT_URL ?? 'http://127.0.0.1:4000';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

const BOOT_KEY = 'redis:boot'; // restart marker (03 section 6.6, D-39)
const MARKER_WAIT_MS = 15_000; // how long to wait for the marker (D-40)
const SEATMAP_WAIT_MS = 15_000; // how long to wait for a fresh seat map (D-40)

const startedAt = Date.now();

const MARKER_CHECK = 'NFR-4: Redis restart marker is set';
const CONFLICT_CHECK = 'NFR-4: hold keys on a seat with an active booking';
const EXPIRY_CHECK = 'NFR-4: hold keys without an expiry';
const FORM_CHECK = 'NFR-4: hold keys in an unexpected form';

type Result = 'PASS' | 'FAIL' | 'SKIPPED';
type Check = { name: string; result: Result; detail: string };
const checks: Check[] = [];

function add(name: string, result: Result, detail: string): void {
  checks.push({ name, result, detail });
}

function expectZero(name: string, count: number, what: string): void {
  add(name, count === 0 ? 'PASS' : 'FAIL', `${count} ${what}`);
}

function need(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing environment variable ${name} (check .env)`);
    process.exit(1);
  }
  return value;
}

async function rows<T extends QueryResultRow>(
  client: PgClient,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await client.query<T>(text, params);
  return result.rows;
}

async function one<T extends QueryResultRow>(
  client: PgClient,
  text: string,
  params: unknown[] = [],
): Promise<T> {
  const first = (await rows<T>(client, text, params))[0];
  if (!first) throw new Error('query returned no row');
  return first;
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

type Ledger = {
  charges: { paymentKey: string; status: string; amountRupees: number }[];
  refunds: { refundKey: string; paymentKey: string; amountRupees: number }[];
  totals: {
    chargeCount: number;
    refundCount: number;
    chargedRupees: number;
    refundedRupees: number;
  };
};

type SeatMap = { generatedAt: string; seats: { id: string; status: string }[] };

type PaymentRow = {
  payment_key: string;
  booking_status: string | null;
  refund_key: string | null;
  refund_status: string | null;
};

async function printContext(client: PgClient): Promise<void> {
  const bookings = await rows<{ status: string; n: number }>(
    client,
    'SELECT status, count(*)::int AS n FROM bookings GROUP BY status ORDER BY status',
  );
  const payments = await rows<{ status: string; n: number }>(
    client,
    'SELECT status, count(*)::int AS n FROM payments GROUP BY status ORDER BY status',
  );
  const line = (list: { status: string; n: number }[]): string =>
    list.length === 0 ? '(none)' : list.map((r) => `${r.status}=${r.n}`).join(', ');
  console.log(`bookings: ${line(bookings)}`);
  console.log(`payments: ${line(payments)}`);
}

async function runDatabaseChecks(client: PgClient): Promise<void> {
  // Settle check (04 Step 4): all four must be 0 before the others mean anything
  const settle = await one<{
    payments_started: number;
    outbox_unsent: number;
    refunds_unfinished: number;
    idem_stuck: number;
  }>(
    client,
    `SELECT
       (SELECT count(*) FROM payments WHERE status = 'started')::int AS payments_started,
       (SELECT count(*) FROM outbox WHERE sent_at IS NULL)::int AS outbox_unsent,
       (SELECT count(*) FROM refunds WHERE status IN ('pending','failed'))::int AS refunds_unfinished,
       (SELECT count(*) FROM idempotency_keys
          WHERE status = 'in_progress' AND updated_at < now() - interval '2 minutes')::int AS idem_stuck`,
  );
  expectZero('Settle: payments still started', settle.payments_started, 'rows');
  expectZero('Settle: outbox rows unsent', settle.outbox_unsent, 'rows');
  expectZero('Settle: refunds pending or failed', settle.refunds_unfinished, 'rows');
  expectZero('Settle: idempotency keys stuck', settle.idem_stuck, 'rows');

  // NFR-1
  const doubles = await rows(
    client,
    `SELECT seat_id FROM bookings
     WHERE status IN ('pending','confirmed')
     GROUP BY seat_id HAVING count(*) > 1`,
  );
  expectZero('NFR-1: seats with 2+ active bookings', doubles.length, 'seats');

  const counts = await one<{ confirmed: number; seats: number }>(
    client,
    `SELECT
       (SELECT count(*) FROM bookings WHERE event_id = $1 AND status = 'confirmed')::int AS confirmed,
       (SELECT count(*) FROM seats WHERE event_id = $1)::int AS seats`,
    [EVENT_ID],
  );
  add(
    'NFR-1: confirmed bookings <= seats of the event',
    counts.confirmed <= counts.seats ? 'PASS' : 'FAIL',
    `${counts.confirmed} confirmed, ${counts.seats} seats (event ${EVENT_ID})`,
  );

  // NFR-2
  const chargedNoBooking = await rows(
    client,
    "SELECT id FROM payments WHERE status = 'succeeded' AND booking_id IS NULL",
  );
  expectZero('NFR-2 A: charged, no booking', chargedNoBooking.length, 'payments');

  const cancelledNoRefund = await rows(
    client,
    `SELECT b.id FROM bookings b
     WHERE b.status IN ('cancelled','refund_failed','refunded')
       AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.booking_id = b.id)`,
  );
  expectZero('NFR-2 B: cancelled, no refund record', cancelledNoRefund.length, 'bookings');

  const unfinishedRefunds = await rows(
    client,
    "SELECT id FROM refunds WHERE status <> 'succeeded'",
  );
  expectZero('NFR-2 C: refund not succeeded', unfinishedRefunds.length, 'refunds');

  // NFR-3
  const wrongRefundCount = await rows(
    client,
    `SELECT b.id FROM bookings b
     LEFT JOIN refunds r ON r.booking_id = b.id
     WHERE b.status IN ('cancelled','refund_failed','refunded')
     GROUP BY b.id HAVING count(r.id) <> 1`,
  );
  expectZero('NFR-3: cancelled with 0 or 2+ refunds', wrongRefundCount.length, 'bookings');

  const refundNotCancelled = await rows(
    client,
    `SELECT r.id FROM refunds r JOIN bookings b ON b.id = r.booking_id
     WHERE b.status IN ('pending','confirmed')`,
  );
  expectZero('NFR-3: refund on a booking not cancelled', refundNotCancelled.length, 'refunds');
}

// The seat map is cached (D-37): 2 s fresh copy, 10 s stale copy. A copy built
// before the audit started may miss the last writes, so the read is repeated
// until the map was built after the audit started (D-40).
async function readFreshSeatMap(): Promise<SeatMap> {
  const url = `${BASE_URL}/api/events/${EVENT_ID}/seats`;
  const deadline = Date.now() + SEATMAP_WAIT_MS;
  for (;;) {
    const map = (await getJson(url)) as SeatMap;
    if (!Array.isArray(map.seats)) throw new Error('seat map has no seats array');
    if (Date.parse(map.generatedAt) >= startedAt) return map;
    if (Date.now() >= deadline) {
      throw new Error(
        `seat map still older than the audit start after ${SEATMAP_WAIT_MS / 1000} s`,
      );
    }
    await sleep(500);
  }
}

async function runSeatMapCheck(client: PgClient): Promise<void> {
  // NFR-4, part that needs no Redis: a seat with an active booking must show "booked"
  try {
    const map = await readFreshSeatMap();
    const statusById = new Map(map.seats.map((s) => [s.id, s.status]));
    const active = await rows<{ seat_id: string }>(
      client,
      `SELECT seat_id::text AS seat_id FROM bookings
       WHERE event_id = $1 AND status IN ('pending','confirmed')`,
      [EVENT_ID],
    );
    const wrong = active.filter((a) => statusById.get(a.seat_id) !== 'booked');
    add(
      'NFR-4: active booking shows as booked (seat map)',
      wrong.length === 0 ? 'PASS' : 'FAIL',
      `${wrong.length} of ${active.length} active seats not shown as booked`,
    );
  } catch (err) {
    add('NFR-4: active booking shows as booked (seat map)', 'FAIL', `could not read the seat map: ${String(err)}`);
  }
}

async function runLedgerChecks(client: PgClient): Promise<void> {
  let ledger: Ledger;
  try {
    ledger = (await getJson(`${MOCK_URL}/admin/ledger`)) as Ledger;
  } catch (err) {
    add('Ledger: read the mock ledger', 'FAIL', `could not read the ledger: ${String(err)}`);
    return;
  }

  const payments = await rows<PaymentRow>(
    client,
    `SELECT p.payment_key, b.status AS booking_status,
            r.refund_key, r.status AS refund_status
     FROM payments p
     LEFT JOIN bookings b ON b.id = p.booking_id
     LEFT JOIN refunds r ON r.payment_id = p.id`,
  );
  const byKey = new Map(payments.map((p) => [p.payment_key, p]));
  const mockRefundKeys = new Set(ledger.refunds.map((r) => r.refundKey));
  const mockChargedKeys = new Set(
    ledger.charges.filter((c) => c.status === 'succeeded').map((c) => c.paymentKey),
  );

  // Every charge that moved money must end as a confirmed booking or a succeeded refund
  let missingInDb = 0;
  let unsettled = 0;
  const examples: string[] = [];
  for (const charge of ledger.charges) {
    if (charge.status !== 'succeeded') continue;
    const p = byKey.get(charge.paymentKey);
    if (!p) {
      missingInDb++;
      if (examples.length < 3) examples.push(`${charge.paymentKey} (no payment row)`);
      continue;
    }
    const confirmed = p.booking_status === 'confirmed';
    const refunded =
      p.refund_status === 'succeeded' && p.refund_key !== null && mockRefundKeys.has(p.refund_key);
    if (!confirmed && !refunded) {
      unsettled++;
      if (examples.length < 3) examples.push(`${charge.paymentKey} (no confirmed booking, no refund)`);
    }
  }
  const bad = missingInDb + unsettled;
  add(
    'Ledger: every charge has a booking or a refund',
    bad === 0 ? 'PASS' : 'FAIL',
    `${bad} charges without outcome (${missingInDb} not in the database, ${unsettled} unsettled)` +
      (examples.length > 0 ? `; e.g. ${examples.join(', ')}` : ''),
  );

  // The other direction: the database says paid, the mock never charged
  const dbSucceeded = await rows<{ payment_key: string }>(
    client,
    "SELECT payment_key FROM payments WHERE status = 'succeeded'",
  );
  const notCharged = dbSucceeded.filter((p) => !mockChargedKeys.has(p.payment_key));
  expectZero('Ledger: database payments the mock never charged', notCharged.length, 'payments');

  // NFR-3 on the mock side: each refundKey executed exactly once
  const duplicates = ledger.refunds.length - mockRefundKeys.size;
  expectZero('Ledger: refundKey executed more than once', duplicates, 'duplicate refunds');

  // Refund keys must match between the mock and the database
  const dbRefunds = await rows<{ refund_key: string }>(
    client,
    "SELECT refund_key FROM refunds WHERE status = 'succeeded'",
  );
  const dbRefundKeys = new Set(dbRefunds.map((r) => r.refund_key));
  const mockOnly = [...mockRefundKeys].filter((k) => !dbRefundKeys.has(k)).length;
  const dbOnly = [...dbRefundKeys].filter((k) => !mockRefundKeys.has(k)).length;
  add(
    'Ledger: refund keys match the database',
    mockOnly === 0 && dbOnly === 0 ? 'PASS' : 'FAIL',
    `${mockOnly} only in the mock, ${dbOnly} only in the database`,
  );

  // Totals
  const db = await one<{
    charge_count: number;
    charged: number;
    refund_count: number;
    refunded: number;
  }>(
    client,
    `SELECT
       (SELECT count(*) FROM payments WHERE status = 'succeeded')::int AS charge_count,
       (SELECT coalesce(sum(amount_rupees), 0) FROM payments WHERE status = 'succeeded')::int AS charged,
       (SELECT count(*) FROM refunds WHERE status = 'succeeded')::int AS refund_count,
       (SELECT coalesce(sum(amount_rupees), 0) FROM refunds WHERE status = 'succeeded')::int AS refunded`,
  );
  const t = ledger.totals;
  const mismatches: string[] = [];
  if (t.chargeCount !== db.charge_count) mismatches.push(`chargeCount mock ${t.chargeCount} vs db ${db.charge_count}`);
  if (t.chargedRupees !== db.charged) mismatches.push(`chargedRupees mock ${t.chargedRupees} vs db ${db.charged}`);
  if (t.refundCount !== db.refund_count) mismatches.push(`refundCount mock ${t.refundCount} vs db ${db.refund_count}`);
  if (t.refundedRupees !== db.refunded) mismatches.push(`refundedRupees mock ${t.refundedRupees} vs db ${db.refunded}`);
  add(
    'Ledger: totals match the database',
    mismatches.length === 0 ? 'PASS' : 'FAIL',
    mismatches.length === 0
      ? `charges ${t.chargeCount} (${t.chargedRupees} rupees), refunds ${t.refundCount} (${t.refundedRupees} rupees)`
      : mismatches.join('; '),
  );

  console.log(
    `mock ledger: ${t.chargeCount} charges (${t.chargedRupees} rupees), ${t.refundCount} refunds (${t.refundedRupees} rupees)`,
  );
}

// NFR-4, Redis half (04 Step 4, D-40): the hold keys in Redis must agree with
// the database. Uses its own Redis client, not the app's.
async function runRedisChecks(pgClient: PgClient): Promise<void> {
  const redisClient = createClient({
    url: REDIS_URL,
    socket: { connectTimeout: 3000, reconnectStrategy: () => false },
  });
  // Without a listener, a connection error would crash the audit
  redisClient.on('error', () => {});

  try {
    await redisClient.connect();
  } catch (err) {
    add(MARKER_CHECK, 'FAIL', `could not reach Redis: ${String(err)}`);
    return;
  }

  try {
    // 1. The restart marker. After a Redis restart the app rebuilds in the
    // background (D-39), so wait a little for it.
    const waitStarted = Date.now();
    let marker = (await redisClient.exists(BOOT_KEY)) === 1;
    while (!marker && Date.now() - waitStarted < MARKER_WAIT_MS) {
      await sleep(500);
      marker = (await redisClient.exists(BOOT_KEY)) === 1;
    }
    const waitedMs = Date.now() - waitStarted;
    add(
      MARKER_CHECK,
      marker ? 'PASS' : 'FAIL',
      marker
        ? waitedMs >= 500
          ? `${BOOT_KEY} exists (appeared after ${(waitedMs / 1000).toFixed(1)} s)`
          : `${BOOT_KEY} exists`
        : `${BOOT_KEY} still missing after ${MARKER_WAIT_MS / 1000} s: Redis lost its data and the app has not rebuilt`,
    );

    // 2. All hold keys, with SCAN (never KEYS, it blocks Redis)
    const found = new Set<string>();
    let cursor = '0';
    do {
      const reply = await redisClient.scan(cursor, { MATCH: 'hold:*', COUNT: 1000 });
      cursor = String(reply.cursor);
      for (const key of reply.keys) found.add(key);
    } while (cursor !== '0');
    const keys = [...found];

    // 3. Key form: hold:{eventId}:{seatId}, plain numbers (D-36)
    const seatToKey = new Map<string, string>();
    const odd: string[] = [];
    for (const key of keys) {
      const m = /^hold:([1-9]\d{0,17}):([1-9]\d{0,17})$/.exec(key);
      const seatId = m?.[2];
      if (seatId === undefined) odd.push(key);
      else seatToKey.set(seatId, key);
    }
    add(
      FORM_CHECK,
      odd.length === 0 ? 'PASS' : 'FAIL',
      `${odd.length} of ${keys.length} hold keys in an unexpected form` +
        (odd.length > 0 ? `; e.g. ${odd.slice(0, 3).join(', ')}` : ''),
    );

    // 4. Every hold key must have an expiry (FR-9). TTL -1 = no expiry.
    const ttls = await Promise.all(keys.map((k) => redisClient.ttl(k)));
    const noExpiry = keys.filter((_, i) => ttls[i] === -1);
    add(
      EXPIRY_CHECK,
      noExpiry.length === 0 ? 'PASS' : 'FAIL',
      `${noExpiry.length} of ${keys.length} hold keys without an expiry` +
        (noExpiry.length > 0 ? `; e.g. ${noExpiry.slice(0, 3).join(', ')}` : ''),
    );

    // 5. No seat with an active booking may still have a hold key
    const seatIds = [...seatToKey.keys()];
    const active =
      seatIds.length === 0
        ? []
        : await rows<{ seat_id: string }>(
            pgClient,
            `SELECT seat_id::text AS seat_id FROM bookings
             WHERE status IN ('pending','confirmed') AND seat_id = ANY($1::bigint[])`,
            [seatIds],
          );
    let longest = 0;
    for (const a of active) {
      const key = seatToKey.get(a.seat_id);
      if (key === undefined) continue;
      const ttl = await redisClient.ttl(key);
      if (ttl > longest) longest = ttl;
    }
    add(
      CONFLICT_CHECK,
      active.length === 0 ? 'PASS' : 'FAIL',
      `${active.length} of ${keys.length} hold keys on a seat with an active booking` +
        (active.length > 0
          ? `; seats ${active.slice(0, 5).map((a) => a.seat_id).join(', ')}; longest remaining life ${longest} s (a leftover ends by itself, rerun after that)`
          : ''),
    );
  } catch (err) {
    add('NFR-4: Redis hold checks', 'FAIL', `a Redis or database call failed: ${String(err)}`);
  } finally {
    try {
      await redisClient.quit();
    } catch {
      // already closed
    }
  }
}

async function main(): Promise<void> {
  const client = new pg.Client({
    host: process.env.POSTGRES_HOST ?? 'localhost',
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    user: need('POSTGRES_USER'),
    password: need('POSTGRES_PASSWORD'),
    database: need('POSTGRES_DB'),
  });
  await client.connect();

  try {
    console.log(`Audit at ${new Date().toISOString()} (event ${EVENT_ID})`);
    await printContext(client);
    await runDatabaseChecks(client);
    await runSeatMapCheck(client);
    await runLedgerChecks(client);
    await runRedisChecks(client);
  } finally {
    await client.end();
  }

  add(
    'Notifications: every notify_ outbox row has a record',
    'SKIPPED',
    'no outbox sender or worker until M6',
  );

  console.log('');
  for (const c of checks) {
    console.log(`${c.result.padEnd(8)} ${c.name.padEnd(52)} ${c.detail}`);
  }
  const failed = checks.filter((c) => c.result === 'FAIL').length;
  const passed = checks.filter((c) => c.result === 'PASS').length;
  const skipped = checks.filter((c) => c.result === 'SKIPPED').length;
  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

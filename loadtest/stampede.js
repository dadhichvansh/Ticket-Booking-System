// The stampede (NFR-5, D-30, D-41). Run it from inside the loadtest/ folder:
//   cd loadtest
//   k6 run stampede.js                                  (5,000 users in 10 s)
//   k6 run -e USERS=30 -e WINDOW_S=3 stampede.js        (small smoke test)
// Needs loadtest/tokens.json from:  npm run loadtest:users
//
// Seat map and hold only (D-41): each user views the seat map and tries to hold
// a seat on POST /api/holds. There is no pay phase until the pay endpoint exists.
// B1 (database-only baseline with pay) is reproducible from commit ef01e9f.
// B2 (holds without Idempotency-Key) is reproducible from commit c8cf256.
import http from 'k6/http';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';
import { pickSeat } from './seats.js';

// ---- settings (change with -e NAME=value) ----
const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const EVENT_ID = __ENV.EVENT_ID || '1';
const USERS = Number(__ENV.USERS || 5000);
const WINDOW_S = Number(__ENV.WINDOW_S || 10);

const tokens = new SharedArray('tokens', () =>
  JSON.parse(open('./tokens.json')),
);
if (tokens.length < USERS) {
  throw new Error(
    `tokens.json has ${tokens.length} tokens but USERS is ${USERS}. Run: npm run loadtest:users`,
  );
}

// 409 (conflict) is a normal answer, not an error. So http_req_failed only
// counts 5xx, 429, timeouts and network errors (NFR-10).
http.setResponseCallback(http.expectedStatuses(200, 201, 409));

// What happened, counted from the user's side. Compare these with Redis.
const holdsOk = new Counter('holds_ok');
const holdsConflict = new Counter('holds_conflict');
const holdsError = new Counter('holds_error'); // every answer that is not 201 or 409
const holdsRateLimited = new Counter('holds_rate_limited'); // 429, also in holds_error
const holdsUnavailable = new Counter('holds_unavailable'); // 503, also in holds_error
const holdConflictMs = new Trend('hold_conflict_ms', true);

export const options = {
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    stampede: {
      executor: 'constant-arrival-rate',
      rate: USERS, // USERS new users ...
      timeUnit: `${WINDOW_S}s`, // ... every WINDOW_S seconds ...
      duration: `${WINDOW_S}s`, // ... for one window = exactly USERS users
      preAllocatedVUs: Math.min(USERS, 500),
      maxVUs: Math.min(USERS, 2000),
    },
  },
  thresholds: {
    'http_req_duration{name:seatmap}': ['p(95)<100', 'p(99)<300'], // NFR-6
    'http_req_duration{name:hold}': ['p(95)<300'], // NFR-7
    hold_conflict_ms: ['p(95)<500'], // NFR-8
    http_req_failed: ['rate<0.01'], // NFR-10
  },
};

// Runs once per k6 run. Every VU gets the same value.
export function setup() {
  return {
    runId: Date.now(),
  };
}

function params(name, token, idempotencyKey) {
  return {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idempotencyKey,
    },
    tags: { name },
  };
}

export default function (data) {
  const i = exec.scenario.iterationInTest; // 0, 1, 2, ... one number per user
  if (i >= USERS) return; // the executor can start one extra iteration: it is not a user
  const token = tokens[i];
  const seatId = String(pickSeat(i));
  const body = JSON.stringify({ eventId: EVENT_ID, seatId });

  // 1. Look at the seat map (public, no token)
  http.get(`${BASE_URL}/api/events/${EVENT_ID}/seats`, {
    tags: { name: 'seatmap' },
  });

  // 2. Try to hold the seat on the real endpoint (Redis decides, D-5).
  // One key per user per run (05 section 7.1).
  const key = `k6-${data.runId}-${i}`;
  const hold = http.post(
    `${BASE_URL}/api/holds`,
    body,
    params('hold', token, key),
  );
  if (hold.status === 201) {
    holdsOk.add(1);
    return;
  }
  if (hold.status === 409) {
    holdsConflict.add(1);
    holdConflictMs.add(hold.timings.duration);
    return;
  }
  holdsError.add(1);
  if (hold.status === 429) holdsRateLimited.add(1);
  if (hold.status === 503) holdsUnavailable.add(1);
}

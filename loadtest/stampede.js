// The stampede (NFR-5, D-30). Run it from inside the loadtest/ folder:
//   cd loadtest
//   k6 run stampede.js                                  (5,000 users in 10 s)
//   k6 run -e USERS=30 -e WINDOW_S=3 stampede.js        (small smoke test)
// Needs loadtest/tokens.json from:  npm run loadtest:users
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
const MAX_PAY_ATTEMPTS = 2; // one try plus one retry after a declined payment (FR-15)

const tokens = new SharedArray('tokens', () =>
  JSON.parse(open('./tokens.json')),
);
if (tokens.length < USERS) {
  throw new Error(
    `tokens.json has ${tokens.length} tokens but USERS is ${USERS}. Run: npm run loadtest:users`,
  );
}

// 409 (conflict) and 402 (declined payment) are normal answers, not errors.
// So http_req_failed only counts 5xx, timeouts and network errors (NFR-10).
http.setResponseCallback(http.expectedStatuses(200, 201, 202, 402, 409));

// What happened, counted from the user's side. Compare these with the database.
const holdsOk = new Counter('holds_ok');
const holdsConflict = new Counter('holds_conflict');
const holdsError = new Counter('holds_error');
const paysConfirmed = new Counter('pays_confirmed');
const paysDeclined = new Counter('pays_declined'); // counts attempts, not users
const paysPending = new Counter('pays_pending_202');
const pays409 = new Counter('pays_409');
const paysError = new Counter('pays_error');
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

function params(name, token) {
  return {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    tags: { name },
  };
}

export default function () {
  const i = exec.scenario.iterationInTest; // 0, 1, 2, ... one number per user
  if (i >= USERS) return; // the executor can start one extra iteration: it is not a user
  const token = tokens[i];
  const seatId = String(pickSeat(i));
  const body = JSON.stringify({ eventId: EVENT_ID, seatId });

  // 1. Look at the seat map (public, no token)
  http.get(`${BASE_URL}/api/events/${EVENT_ID}/seats`, {
    tags: { name: 'seatmap' },
  });

  // 2. Try to hold the seat
  const hold = http.post(
    `${BASE_URL}/api/baseline/holds`,
    body,
    params('hold', token),
  );
  if (hold.status === 409) {
    holdsConflict.add(1);
    holdConflictMs.add(hold.timings.duration);
    return;
  }
  if (hold.status !== 201) {
    holdsError.add(1);
    return;
  }
  holdsOk.add(1);

  // 3. Pay. A declined payment (402) keeps the hold, so the user tries again.
  for (let attempt = 1; attempt <= MAX_PAY_ATTEMPTS; attempt++) {
    const pay = http.post(
      `${BASE_URL}/api/baseline/payments`,
      body,
      params('pay', token),
    );
    if (pay.status === 201) {
      paysConfirmed.add(1);
      return;
    }
    if (pay.status === 202) {
      paysPending.add(1);
      return;
    }
    if (pay.status === 402) {
      paysDeclined.add(1);
      continue;
    }
    if (pay.status === 409) {
      pays409.add(1);
      return;
    }
    paysError.add(1);
    return;
  }
}
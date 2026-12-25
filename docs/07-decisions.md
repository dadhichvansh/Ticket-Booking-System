# 07 - Decisions

## D-1: Add cancellation/refund and mock notifications to v1

- Date: 2026-10-12
- Alternatives: keep both out of v1 (parking lot); use a real email/SMS provider
- Why: exercise idempotency, state machines, and queue failure handling (stated learning goals)
- Trade-offs: v1 grows by about two milestones; constrained to full refunds and mock sender

## D-2: Holds may be lost on Redis restart; bookings may not

- Date: 2026-10-29
- Alternatives: persist holds in PostgreSQL as the source of truth; Redis persistence (AOF)
- Why: holds are short-lived (5 min) and the DB is the source of truth for confirmed bookings
- Trade-offs: after a Redis restart, some users lose their hold and must retry; recovery logic must be correct (NFR-12, NFR-4)
- Status: closed (defended) on 2026-10-30. Section 5.2 of 03-system-design.md covers it: pay without a hold is rejected, payments already `started` continue, the PostgreSQL constraint decides, and an optional rebuild reduces conflicts. Revisit only if failure test 4 (restart Redis during the stampede) fails in Phase 4.

## D-3: Redis decides holds; PostgreSQL is the final judge for bookings

- Date: 2026-10-30
- Alternatives: database only; Redis only
- Why: Redis is fast and auto-expires holds, so losers get a quick 409. A unique constraint in PostgreSQL makes double booking impossible even if Redis or the app is wrong (NFR-1).
- Trade-offs: two places hold seat state, so they can disagree (NFR-4); recovery logic must be correct
- Build order: database-only version first, then add Redis, so the benchmark shows the difference

## D-4: Seat-map cache lives only 2 seconds, with no manual invalidation

- Date: 2026-10-30
- Alternatives: invalidate the cache on every hold or booking; longer cache time; no cache
- Why: a 2-second cache takes almost all read load off PostgreSQL during the stampede (NFR-6), and a stale map is harmless because the hold step is the real authority and gives a 409
- Trade-offs: users can briefly see a seat as free that is already held, and get a 409 when they click it

## D-5: Seat holds are taken with one atomic Lua script in Redis

- Date: 2026-10-30
- Alternatives: separate check and set commands; Redis transactions (WATCH/MULTI); locking in PostgreSQL
- Why: check-and-set must be one uninterruptible step, and a Lua script also lets me enforce "one hold per user" (FR-10) across two keys in the same step
- Trade-offs: the logic lives in a script that needs careful testing; Redis cannot enforce the rule after a restart, so the PostgreSQL constraint remains the final judge (D-3)

## D-6: Double booking is blocked by a partial unique index on active bookings

- Date: 2026-10-31
- Alternatives: plain UNIQUE (seat_id); one row per seat with a status column; locking in app code
- Why: only `pending` and `confirmed` bookings block a seat, so a cancelled seat can be booked again (FR-20), and PostgreSQL refuses a second active booking even if Redis or the app is wrong (NFR-1, D-3)
- Trade-offs: a "seat lost during payment" booking must be inserted directly as `cancelled`; status changes need guarded updates (UPDATE ... WHERE status = 'confirmed')

## D-7: Only one payment in flight per user and seat; refunds get a `dead` status

- Date: 2026-10-31
- Alternatives: no guard (rely on idempotency keys only); lock in app code; no `dead` status (recovery re-sends forever)
- Why: a partial unique index on in-flight payments lets PostgreSQL stop a double charge even if the idempotency layer is bypassed (NFR-2). The `dead` status keeps the retry limit real (FR-22) and lets the recovery job skip refunds waiting for manual resolution.
- Trade-offs: if a payment is stuck `started`, the same user cannot pay again for that seat until the recovery job marks it `failed` (about 60 to 90 seconds)

## D-8: Duplicates are stopped by unique constraints on (booking, type)

- Date: 2026-10-31
- Alternatives: a free-text dedupe key; checking in app code before inserting; no outbox uniqueness
- Why: `UNIQUE (booking_id, type)` on `notifications` and `outbox` lets PostgreSQL reject duplicates (FR-28), even when RabbitMQ delivers a job twice
- Trade-offs: each booking gets at most one notification of each type. This is enough for v1, because a booking is confirmed, cancelled and refunded at most once each.

## D-9: Login token is a signed token (JWT), checked without a database

- Date: 2026-11-01
- Alternatives: random session IDs stored in Redis; session IDs stored in PostgreSQL
- Why: app copies must stay stateless (03 section 4). A signed token is verified by any copy with a shared secret, and it does not break when Redis restarts (NFR-12).
- Trade-offs: a token cannot be cancelled before it expires (no logout list). Acceptable in v1, because roles, password reset and refresh tokens are out of scope.

## D-10: Rate limiter lets requests through if Redis is unreachable

- Date: 2026-11-01
- Alternatives: reject requests when Redis is down; keep counters in each app copy's memory
- Why: rejecting would create 5xx errors during a Redis restart (NFR-10, NFR-12). Per-copy counters would break the "stateless" rule and give wrong totals with 2+ copies.
- Trade-offs: during a Redis outage there is no rate limiting for a short time. The PostgreSQL constraints still guard correctness.

## D-11: Money is stored as whole rupees (INR), integers only

- Date: 2026-11-01
- Alternatives: paise as the smallest unit (what real payment gateways use); decimal/NUMERIC; floats
- Why: v1 has no fractional prices, tax, coupons or partial refunds, so whole rupees are enough and need no conversion. Integers avoid float rounding bugs.
- Trade-offs: if fractional amounts are ever needed, columns must be migrated to paise. A real gateway integration (parking lot item 4) would also need paise.

## D-12: Passwords are hashed with argon2

- Date: 2026-11-04
- Alternatives: bcrypt
- Why: argon2 is a modern password hash with no 72-byte input limit, and FR-3 only requires "hashed"
- Trade-offs: it uses memory as well as CPU, so test users must be logged in gradually in Phase 4

## D-13: After Redis grants a hold, the app checks PostgreSQL for a booking

- Date: 2026-11-04
- Alternatives: keep a "booked" set in Redis; do the PostgreSQL check before Redis for every request
- Why: a confirmed booking deletes the hold key, so Redis alone cannot know the seat is booked (FR-8). Checking after the Redis step means only winners cost one indexed query, and losers still get a fast 409 (NFR-8).
- Trade-offs: requests for already-booked seats still reach PostgreSQL. If Phase 4 shows this hurts, add a "booked" flag in Redis and log a new decision.

## D-14: Hold requests also use the idempotency table in PostgreSQL

- Date: 2026-11-04
- Alternatives: rely only on Redis (a repeat by the same user for the same seat returns the same hold)
- Why: FR-23 names hold explicitly, and 03 section 5.3 says all three endpoints use the same mechanism
- Trade-offs: each hold request adds PostgreSQL writes on the hot path, which could threaten NFR-7. Measure in Phase 4. If it fails, revisit (for example, keep hold keys in Redis only).

## D-15: While Redis is down, hold actions return 503 and PostgreSQL-only actions keep working

- Date: 2026-11-04
- Alternatives: fall back to holds in PostgreSQL; return 503 for everything
- Why: a second hold system during an outage could disagree with Redis after it returns (NFR-4). Cancel and my bookings need only PostgreSQL, so they should keep working (NFR-12).
- Trade-offs: users cannot take new holds during an outage. Seat-map fallback adds load on PostgreSQL for a short time.

## D-16: The mock payment service keeps its own independent record

- Date: 2026-11-04
- Alternatives: store mock charges in the app's PostgreSQL
- Why: NFR-2 and NFR-3 are about money moving. A separate record can prove it independently, and it survives a mock crash.
- Trade-offs: one more small storage to run and reset between tests

## D-17: No Prometheus or Grafana in v1; metrics are read from /metrics and k6

- Date: 2026-11-04
- Alternatives: add Prometheus and Grafana for second-by-second graphs; keep them in the Parking Lot
- Why: the proof I keep for interviews and my resume comes from k6 results and saved `/metrics` snapshots taken before and after each benchmark. Two more containers would also add load on an 12 GB machine and could distort results (NFR-20).
- Trade-offs: no graph of what happens second by second during the stampede or the failure tests. Only before and after totals, plus k6's own latency output.

## D-18: The naive baseline uses a `pending` booking row as its hold

- Date: 2026-11-05
- Alternatives: a separate holds table in PostgreSQL; a baseline with no holds at all
- Why: the schema already has `pending` and the unique index, so the baseline needs no extra table and still cannot double book (NFR-1). It gives an honest "before" for the Redis benchmark (D-3).
- Trade-offs: baseline-only code with a sweep query for expiry. It is deleted in M4. The final system never creates `pending` rows.

## D-19: Plain `pg` with hand-written SQL, no ORM

- Date: 2026-11-15
- Alternatives: Prisma; another ORM or query builder
- Why: the important parts of this system are raw SQL anyway: the partial unique indexes (D-6, D-7), guarded updates (`UPDATE ... WHERE status = 'confirmed'`) and `FOR UPDATE SKIP LOCKED` (04 outbox). An ORM would not remove that SQL and would add a second schema source next to `001_init.sql`. BIGINT ids come back from `pg` as strings, which matches the API (05 section 1). An ORM would also use extra RAM on an 12 GB machine (D-17).
- Trade-offs: row types are written by hand, and a column rename must be changed in the SQL and the type. No generated migrations; `001_init.sql` stays the only schema file.

## D-20: TypeScript, run with tsx in development and built with tsc

- Date: 2026-11-15
- Alternatives: plain JavaScript; ts-node
- Why: types catch mistakes around ids (string) and money (integer) before they run. `tsx` starts fast and needs no build step in development. `tsc` builds the version that runs in Docker later. `strict` and `noUncheckedIndexedAccess` are on.
- Trade-offs: a build step for the container image; relative imports must end in `.js` (NodeNext).

## D-21: Three layers: routes, controllers, services

- Date: 2026-11-15
- Alternatives: all logic inside route files; only routes and services
- Why: routes only map paths, controllers only read the request and send the response (no SQL), services hold the logic and SQL (no `req` or `res`). Services can later be called from the worker without Express (M6).
- Trade-offs: three files per feature, which is more typing for small endpoints.

## D-22: `not_found` error code, `rememberBase`, and trailing-slash fix for route labels

- Date: 2026-11-15
- Alternatives: let Express send its default 404 page; log the real URL as the route label
- Why: unknown routes must use the same error format as every other error (05 section 1), so `not_found` (404) was added. Express resets `req.baseUrl` when an error happens, so `rememberBase` saves it first and the logger can build full route patterns such as `/api/events/:eventId` for errors too. The logger removes a trailing slash, so the list route is `/api/events` and not `/api/events/`. Metrics in M8 need `route` to be a pattern, never a real URL (05 section 10.2).
- Trade-offs: each mounted router needs `rememberBase`. Requests that fail before a route matches (for example broken JSON) log `route: "unmatched"`.

## D-23: The mock payment service stores its data in SQLite (better-sqlite3) on a Docker volume

- Date: 2026-11-16
- Alternatives: JSON file; append-only log file; `node:sqlite` (experimental in Node 22); Redis; a second PostgreSQL
- Why: the mock is the independent witness for NFR-2 and NFR-3 (D-16), so every charge and refund must be on disk before it replies. SQLite gives atomic transactions, and `UNIQUE` on `payment_key` and `refund_key` makes "same key twice, one charge" a database rule. A JSON file would need hand-written atomic writes and locking. Redis is restarted in failure test F4, and a second PostgreSQL costs too much RAM (D-17).
- Trade-offs: `better-sqlite3` is a native package, so the Docker image uses a Debian-based Node image (not Alpine). Needs `journal_mode = WAL` and `synchronous = FULL` so that "written before reply" is real.

## D-24: The naive baseline lives in one folder, `src/baseline/`

- Date: 2026-11-22
- Alternatives: baseline code mixed into the normal routes, controllers and services
- Why: D-18 says the baseline is deleted in M4. One folder with one mount line in `app.ts` means deleting it cannot break real code. It has no Redis, no idempotency and no rate limit, because that is the "before" picture.
- Trade-offs: the baseline duplicates a little logic that the real flow will rewrite in M4 and M5.

## D-25: k6 runs on Windows, and the stampede users are created through real signup and login

- Date: 2026-11-22
- Alternatives: k6 in Docker; users inserted by SQL with minted tokens
- Why: Docker is limited to 6 GB (D-17), so k6 runs on the host. Real signup and login keeps the test honest and uses the same path a user would. Users are created in small batches (D-12).
- Trade-offs: setup is slow because argon2 uses CPU and memory. k6 shares the CPU with the app, and this is written in 09-benchmarks.md.

## D-26: The baseline pay endpoint writes naive `payments` rows

- Date: 2026-11-24
- Alternatives: baseline pay writes no `payments` row (smaller code)
- Why: with no `payments` rows, the NFR-2 audit queries would read an empty table and pass without checking anything. A naive row (call the mock first, then one transaction that confirms the booking and inserts the payment) lets the audit see the real gap, so benchmark B1 is an honest "before" for M5 and M6.
- Trade-offs: the baseline has no write-first step, no idempotency and no recovery job, so a crash or timeout after a successful charge can leave money taken with no booking. This is expected in B1 and is closed in M5 and M6. If a charge succeeds but the booking update changes 0 rows, the payment row is saved with `booking_id` NULL and the answer is `409 seat_lost`, so the audit can see it.

## D-27: The baseline cancel refunds inside the request and has no retry

- Date: 2026-11-24
- Alternatives: baseline cancel only changes the booking status and never calls the mock refund
- Why: without a refund call, the NFR-2 and NFR-3 audit queries would flag every cancelled booking and show nothing useful. With a naive refund call (cancel first, then refund, then one transaction that saves the refund row and sets `refunded`), the audit sees a real gap when the refund fails.
- Trade-offs: the refund happens inside the request, which the final design does not do (M5 and M6 use outbox rows and the worker). If the refund fails or the result is unknown, the booking stays `cancelled` with no `refunds` row and nothing retries. This is expected in B1 and is closed in M5 and M6.

## D-28: The baseline sweep deletes expired `pending` holds, lazily, one seat at a time

- Date: 2026-11-25
- Alternatives: the sweep sets expired `pending` rows to `cancelled` (as D-18 first described); a timer that sweeps all seats every few seconds
- Why: a `cancelled` row with no payment and no refund would be flagged by the NFR-2 audit query B for every expired hold. An expired hold never had a payment, so deleting it loses nothing and keeps the audit queries from 04 unchanged. Running the delete for one seat right before the hold insert uses the unique index on `seat_id`, needs no timer, and keeps all baseline code inside `src/baseline/` (D-24).
- Trade-offs: the seat map shows an expired baseline hold as booked until someone tries to hold that seat, so NFR-14 is not met in the baseline. This is expected in B1. If the sweep deletes a hold while its owner is paying, the charge can succeed with no booking (`409 seat_lost`, `payments.booking_id` NULL). The audit sees it, and M4 to M6 close it.

## D-29: The stampede users are created by a Node script, and their tokens are saved to a file

- Date: 2026-11-26
- Alternatives: create the users in the k6 `setup()` function; insert users by SQL with minted tokens (already rejected in D-25)
- Why: argon2 makes signup and login slow (D-12), and k6's `setup()` has a time limit and runs once per test, so a failure would force a full rerun. A separate script is resumable: emails are fixed (`stampede-N@example.com`), an existing user (409) is only logged in, and the tokens go to `loadtest/tokens.json` for k6 to read. It uses the real signup and login (D-25).
- Trade-offs: one more script to run before each benchmark. Tokens expire, so the script is run again before a benchmark if the earlier tokens are older than `JWT_EXPIRES_IN_SECONDS`. The token file is listed in `.gitignore`.

## D-30: The stampede scenario is fixed and deterministic, so every benchmark sees the same demand

- Date: 2026-11-28
- Alternatives: seat choice with `Math.random` (different demand in every run); a closed model with 5,000 VUs that each sleep a random time; a scenario that only does holds
- Why: NFR-5 asks for 5,000 users, 200 seats and a 10-second window, with a mix of popular and spread seats. The `constant-arrival-rate` executor starts exactly 5,000 users evenly over the window and does not slow down when the server is slow (open model), so a slow server shows up as bad latency and not as less load. The seat for user number i comes from a fixed formula in `loadtest/seats.js`, so B1 to B4 see the same demand and can be compared (NFR-20). Each user views the seat map, tries to hold, and if the hold works pays, with one retry after a declined payment (FR-15). The thresholds in the script copy NFR-6 to NFR-8 and NFR-10. 409 and 402 are expected answers and are not counted as errors.
- Trade-offs: the split "about 60% of users want one of 20 popular seats" is my choice, not a number from the requirements. Every user views the seat map once, before holding, so NFR-6 is measured on one read per user. Cancel is not part of the stampede. If k6 runs out of VUs (`maxVUs` 2000), iterations are dropped and the summary shows it. k6 shares CPU and memory with the app (D-25).

## D-31: The audit is one TypeScript script that checks the database and the mock ledger together

- Date: 2026-12-01
- Alternatives: a SQL file run through psql with a PowerShell wrapper
- Why: NFR-2 and NFR-3 are about money moving, and the database cannot see inside the payment service (04, "What the database cannot prove"). One script can run the settle check and the NFR-1 to NFR-4 queries from 04 Step 4, read `GET /admin/ledger` from the mock, match charges and refunds by key, and print PASS, FAIL or SKIPPED for each check with a non-zero exit code on any failure. The same script is reused in M5, M6 and M10.
- Trade-offs: the script assumes a clean start (mock reset, no leftover payments or bookings from other tests), because it audits the whole database and compares it with the whole ledger. The seat-map check needs the app running. The Redis half of NFR-4 and the notification check are printed as SKIPPED until M4 and M6, with the reason. A FAIL in benchmark B1 is expected on the naive baseline and is the "before" picture, not a script bug.

## D-32: Redis runs without persistence

- Date: 2026-12-08
- Alternatives: the image's default snapshots (RDB); append-only file (AOF)
- Why: D-2 accepts that holds are lost on a Redis restart. With snapshots, a restart could bring back old holds and the `redis:boot` marker, so the app would not run the rebuild (03 sections 5.2 and 6.6). An empty Redis after a restart is a clear, known state.
- Trade-offs: every restart loses all holds, the seat-map cache and the rate-limit counters. PostgreSQL still protects bookings (D-3).

## D-33: node-redis client, commands fail at once when Redis is down, app starts without Redis

- Date: 2026-12-09
- Alternatives: ioredis; commands wait in a queue until Redis returns; the app refuses to start without Redis
- Why: the node-redis package (`redis`) ships its own TypeScript types and supports Lua scripts (D-5). With the offline queue disabled, a command sent while Redis is down fails at once, so a hold request can answer `503` fast (D-15, NFR-10) instead of hanging. The app starts without Redis and the client reconnects by itself, so a Redis restart (F4, NFR-12) never crashes an app copy.
- Trade-offs: a request during a Redis outage fails instead of waiting, which is intended. The reconnect wait grows from 200 ms to 2 s and stays there.

## D-34: Redis scripts are sent with EVAL, not EVALSHA

- Date: 2026-12-10
- Alternatives: SCRIPT LOAD once and call EVALSHA (smaller messages); node-redis `defineScript`
- Why: Redis runs without persistence (D-32), so a restart also forgets loaded scripts. EVALSHA would then fail with NOSCRIPT until the script is loaded again, which would hurt failure test F4 (NFR-12). EVAL sends the script text on every call, so a restart changes nothing. The scripts are about 20 lines.
- Trade-offs: every hold request sends the script text to Redis. The cost is not measured. If B2 shows it matters, switch to EVALSHA with a reload on NOSCRIPT and log a new decision.

## D-35: In M4 the hold route has no Idempotency-Key header yet

- Date: 2026-12-10
- Alternatives: build the idempotency table now (D-14); require the header in M4 and ignore it
- Why: the idempotency table and its rules are built in M5 (05 section 7.1). Adding D-14's extra PostgreSQL writes now would add load before benchmark B2 and would be half-built. A repeat by the same user for the same seat already returns the existing hold with 200, and PostgreSQL still decides bookings (NFR-1).
- Trade-offs: until M5, `POST /api/holds` does not follow FR-23 fully. M5 closes this, and D-14 stays valid for the final system.

## D-36: Seat membership is checked against an in-memory list of seat ids, loaded once per event

- Date: 2026-12-12
- Alternatives: one indexed PostgreSQL lookup on `seats` for every hold request (05 section 7.2 step 1); skip the check and let the winner's PostgreSQL query catch a wrong seat
- Why: the lookup would send every hold request, including losers, to PostgreSQL. That breaks "losers are answered by Redis alone" (NFR-8) and competes for the 10 pool connections during the stampede. Seats are seeded and never change (A-4), and 05 section 7.2 allows an in-memory list if the lookup is slow. The list holds seat ids as PostgreSQL prints them, so `"0160"` is rejected. Otherwise Redis would get two different keys (`hold:1:0160` and `hold:1:160`) for one seat. Concurrent first requests share one load, and an empty result is never stored, so random event ids cannot grow memory.
- Trade-offs: each app copy keeps its own identical list. This does not break the stateless rule (03 section 4), because the list decides nothing about who owns a seat. If seats are ever edited at runtime, the list needs a refresh rule.

## D-37: Seat-map cache rules: 2 s fresh copy, 10 s stale copy, owner-checked rebuild lock

- Date: 2026-12-14
- Alternatives: no cache until B2 shows it is needed; one copy without a stale copy; invalidate the cache on every hold and booking
- Why: the 2 s fresh copy takes the seat-map read load off PostgreSQL during the stampede (NFR-6, D-4). One request rebuilds under a `SET NX` lock (5 s, removed only by its owner), and the others return the 10 s stale copy (03 section 6.4), so PostgreSQL gets about one rebuild per event per 2 s. When there is no stale copy yet (first request after a restart), a request that lost the lock polls the fresh key for up to 200 ms and then builds the map itself without storing it. Only maps with `holdsKnown: true` are stored, so a map built without holds is never served after Redis returns. The event id is turned into its canonical form first (`01` becomes `1`), because `hold:01:5` and `hold:1:5` are different Redis keys. Cache commands are sent with EVAL (D-34).
- Trade-offs: a user can see a seat as available for up to 2 s after it was held or booked, and up to 10 s when the stale copy is served. The hold step still decides and answers 409 (D-4). Audit checks that read the seat map must run at least 10 s after the last write. A request with no stale copy that loses the lock can wait up to 200 ms.

## D-38: Rate limits use fixed one-second counters in Redis, set with one script

- Date: 2026-12-19
- Alternatives: sliding window log (a sorted set per key); token bucket; counters in each app copy's memory; separate INCR and PEXPIRE commands
- Why: NFR-16 and 03 section 6.5 describe a count per second per user and per IP. A fixed one-second counter costs one Redis round trip per check and one small key that expires by itself after 2 s. INCR and PEXPIRE run in one script (EVAL, D-34), so a crash between two commands cannot leave a counter that never expires. Per-copy counters would break the stateless rule and give wrong totals with 2 or more copies (D-10). The per-IP check runs first in `app.ts`, before the body is read. The per-user check runs right after `requireAuth` on each route that needs a token (05 section 1, order of checks). The seat map, signup and login have no token, so only the IP limit applies to them. If Redis cannot be reached, the request is let through (D-10).
- Trade-offs: a fixed window allows a short burst of up to twice the limit across a second boundary (20 at the end of one second and 20 at the start of the next). Each request adds one or two Redis round trips on the hot path, so B2 includes this cost. Behind Nginx (M7), `req.ip` is the proxy address until Express is told which proxy to trust, so M7 must set that. The baseline routes have no per-user limit (D-24).

## D-39: A restart marker in Redis; the hold script refuses work until it is set; the rebuild runs once under a lock

- Date: 2026-12-19
- Alternatives: a separate EXISTS before every hold; a timer in each app copy that checks every second; run the rebuild only at app start; no marker (rely only on the PostgreSQL constraint, 03 section 5.2 rule 2)
- Why: 03 sections 5.2 and 6.6 and 05 section 9 say that after Redis loses its data, one app copy rebuilds before new holds are accepted, and the other copies answer holds with 503 until the marker `redis:boot` exists. The check is part of the take-hold Lua script (the marker key is passed as KEYS[3]), so it costs no extra Redis round trip on the hot path (NFR-7). A "not ready" answer returns 503 with `Retry-After: 2` and starts the rebuild in the background. The Redis client's `ready` event starts it too, so a restart is repaired within about a second even when no user is sending requests. Inside one process all callers share one running rebuild. Across app copies a lock (`redis:boot:lock`, 60 s, removed only by its owner) lets one copy run it. The rebuild re-holds every seat that has a `started` payment, for that payment's user, with life = payment timeout + 30 s (05 section 7.4). It uses the same take-hold script with the marker check switched off. The seat-map cache is not rebuilt eagerly: it is empty after a restart, and D-37 rebuilds it on the first read under its own lock. If the rebuild fails (for example PostgreSQL is down), the lock is released at once, the marker stays missing, and the next hold request or Redis reconnect tries again.
- Trade-offs: after every Redis restart or flush, new holds get 503 for a short time (expected, 05 section 9, not an NFR-10 failure in F4). The first hold on an empty Redis also gets one 503. Before M5 no payment is `started`, so the rebuild re-holds nothing (tested with a hand-inserted row). The marker has no expiry. If Redis restarts again while a rebuild is running, the marker can be set with some seats not re-held; the PostgreSQL constraint still decides who gets the booking (03 section 5.2 rule 2). Any test or benchmark that flushes Redis must wait for the marker before it sends holds.


## D-40: The audit checks Redis holds with SCAN, waits up to 15 s for the restart marker, and reads a seat map built after it started

- Date: 2026-12-20
- Alternatives: KEYS instead of SCAN; wait the full hold life inside the audit; delete the seat-map cache keys before reading the map; leave the Redis half of NFR-4 as SKIPPED until M10
- Why: 04 Step 4 asks for the Redis half of NFR-4. Every `hold:*` key is listed with SCAN (never KEYS, because KEYS blocks Redis while it runs), and no seat with an active booking may have one. The audit also checks that every hold key has an expiry (a key without one would block a seat forever, FR-9) and that every key has the plain form `hold:{eventId}:{seatId}` (D-36). The restart marker `redis:boot` must exist (03 section 6.6), because a wiped Redis that was never rebuilt is not "consistent after recovery" (NFR-4). The audit polls for the marker for up to 15 s, because the app rebuilds in the background after a reconnect (D-39). The seat map is cached (D-37), so the audit repeats the read until `generatedAt` is later than the audit start, for up to 15 s. A map built after the start contains every write made before it.
- Trade-offs: after a Redis outage during a payment, a hold key can stay next to a confirmed booking until its life ends. The booking is already safe, because the D-13 check and "booked wins over held" protect the seat. The audit then reports FAIL with the longest remaining life, and the run is repeated after that time. In runs that only take holds (B2) there are no bookings, so the active-booking check passes without testing much. It becomes meaningful with M5. The audit cannot see holds that already expired.


## D-41: B2 measures the seat map and holds only; the pay phase returns in B3 and B4

- Date: 2026-12-20
- Alternatives: a temporary pay endpoint that reads Redis holds; skip B2 until M5 is built
- Why: M4 replaces the hold and the seat-map read, so B2 compares exactly those with B1. The baseline pay endpoint needs a `pending` booking row as the hold (D-18), so it cannot pay for a Redis hold. A temporary pay endpoint would be code that M5 replaces, and M4 is only done when B2 is recorded (06). In `stampede.js` the B2 run calls the real `POST /api/holds` and the cached seat map, and has no pay phase. The `pays_*` counters stay at 0. The scenario (5,000 users over 10 s, the seat formula in `loadtest/seats.js`) is the same as B1. B3 and B4 run the full scenario with the real pay endpoint after M5 (D-30).
- Trade-offs: B2 sends fewer requests per winning user than B1. In B1, 222 of the 6,176 requests were payments. So B2 is compared with B1 only on the seat map latency, the hold latency, the hold conflict latency, `dropped_iterations` and the real user count (`holds_ok + holds_conflict + holds_error`). It is not compared on payments or total requests. A user who wins a hold in B2 cannot pay, so the hold stays in Redis for 5 minutes. Redis is flushed before each run, and the app must have set `redis:boot` before k6 starts. Within 5 minutes of the run, the number of `hold:*` keys in Redis must equal `holds_ok`. B1 stays reproducible from commit `ef01e9f`.

## D-42: Idempotency is a service function that wraps the work of hold, pay and cancel

- Date: 2026-12-25
- Alternatives: an Express middleware that intercepts the response; separate code in each endpoint
- Why: 05 section 7.1 checks the input before the key is claimed, and the controller already does that. `runIdempotent` claims the key, runs the work, saves every answer below 500 (business errors too) and deletes the claim on a 5xx. It has no `req` or `res` (D-21). The fingerprint is a SHA-256 of method, path and validated body.
- Trade-offs: each of the three controllers has to call it. Unknown body fields are dropped by validation, so they do not change the fingerprint. A replayed error body keeps the correlationId of the first request. If saving the answer fails, the key stays `in_progress` until the 2-minute takeover. A first request that is still running after 2 minutes can be taken over, so the payment key and the database constraints remain the second layer (03 section 5.3).

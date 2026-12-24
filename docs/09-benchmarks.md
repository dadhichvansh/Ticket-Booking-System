# 09 - Benchmarks

## Test machine (A-6)

- CPU: Intel Core i5-12450HX (12th Gen)
- CPU cores/threads: 8 cores / 12 logical processors, 2.40 GHz base speed
- RAM: 12 GB
- Disk: NVMe SSD
- OS: Windows 11
- Docker version: 29.9.2 (from `docker --version`)
- Memory available to Docker (WSL2 limit): 5.64 GB (`docker info --format "{{.MemTotal}}"` = 6061596672 bytes; `.wslconfig` set to memory=6GB, processors=8, swap=2GB)
- Note: 503 responses during failure test F4 (Redis restart) are expected and are not NFR-10 failures (05 section 9).

## B1: naive baseline (database only), full stampede

Purpose: the "before" picture for B2 (Redis). The baseline has no Redis, no idempotency, no rate limit and no recovery job (D-18, D-24, D-26 to D-28).

| Item         | Value                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Date         | 2026-12-03 (India Standard Time, UTC+05:30)                                                                                    |
| k6 run       | started 16:29:01, ended about 16:29:24 (21.3 s in total)                                                                       |
| Audit run    | 16:38                                                                                                                          |
| Code version | commit `ef01e9f`                                                                                                               |
| Load tool    | k6 v2.4.0 on Windows (D-25)                                                                                                    |
| App          | 1 copy on the host with `npm run dev`, port 3000, database pool max 10, one request log line per request at level info         |
| Database     | PostgreSQL 16 in Docker. 5,001 users (5,000 stampede users and 1 older test user). Event 1 (Rock Night): 200 seats, 500 rupees |
| Mock payment | Docker, default settings: failureRate 0.1, delay 50 to 2000 ms, chargeMode normal. App payment timeout 5,000 ms                |
| Not present  | Redis, RabbitMQ, Nginx, worker, `/metrics` (M8). So there is no metrics snapshot for B1                                        |
| Setup time   | 389 s to create 5,000 users and tokens (30 of them already existed). Slow because of argon2 (D-12)                             |

### Scenario (D-30)

5,000 users start evenly over 10 s (500 per second, open model). k6 may use 500 to 2,000 virtual users (VUs). Each user views the seat map, tries to hold a seat on `/api/baseline/holds`, and if the hold works, pays on `/api/baseline/payments`. After a declined payment (402) the user retries once. A 409 on the hold ends that user's run. The seat for each user comes from a fixed formula in `loadtest/seats.js`, so B1 to B4 see the same demand. The scenario is not changed between B1 and B4.

### Commands

```powershell
# Reset (repo root)
curl.exe -s -X POST http://127.0.0.1:4000/admin/reset
docker compose exec -T postgres psql -U ticketbookinguser -d ticketbooking -c "DELETE FROM refunds;"
docker compose exec -T postgres psql -U ticketbookinguser -d ticketbooking -c "DELETE FROM payments;"
docker compose exec -T postgres psql -U ticketbookinguser -d ticketbooking -c "DELETE FROM bookings;"

# Users and tokens (repo root)
npm run loadtest:users

# Stampede (repo root)
Push-Location loadtest
k6 run stampede.js 2>&1 | Tee-Object ..\benchmarks\b1-k6-output.txt
Pop-Location

# Audit (repo root), after k6 has finished
npm run loadtest:audit | Tee-Object benchmarks\b1-audit-output.txt
```

Raw output: `benchmarks/b1-k6-output.txt` and `benchmarks/b1-audit-output.txt`. The k6 file contains garbled box characters from the Windows console. The numbers are not affected.

### k6 results

| Metric                                       | Value                                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Users started (`iterations`)                 | 2,977                                                                                        |
| Users dropped (`dropped_iterations`)         | 2,023 (2,977 + 2,023 = 5,000)                                                                |
| Real users that ran                          | 2,977 = `holds_ok` 200 + `holds_conflict` 2,777 (`holds_error` was never counted)            |
| VU cap                                       | reached 2,000 VUs about 8 to 9 s into the window (k6 warning "Insufficient VUs" at 16:29:11) |
| HTTP requests                                | 6,176 in total: 2,977 seat maps, 2,977 holds, 222 payments                                   |
| Average request rate                         | 289.9 requests/s (6,176 requests over the full 21.3 s)                                       |
| Failed requests (`http_req_failed`)          | 0.00% (0 of 6,176)                                                                           |
| Payments                                     | `pays_confirmed` 198, `pays_declined` 24 (attempts, not users)                               |
| `pays_pending_202`, `pays_409`, `pays_error` | never counted                                                                                |

| Latency | Seat map | Hold (all) | Hold conflict (409) | All requests |
| ------- | -------- | ---------- | ------------------- | ------------ |
| Samples | 2,977    | 2,977      | 2,777               | 6,176        |
| Average | 3.6 s    | 3.9 s      | 4.05 s              | 3.83 s       |
| Median  | 3.72 s   | 3.62 s     | 3.65 s              | 3.65 s       |
| p90     | 6.34 s   | 6.7 s      | 6.7 s               | 6.62 s       |
| p95     | 6.57 s   | 6.76 s     | 6.77 s              | 6.74 s       |
| p99     | 6.76 s   | 6.89 s     | 6.89 s              | 7.77 s       |
| Max     | 6.84 s   | 6.94 s     | 6.94 s              | 11.03 s      |

### Targets

| Target                                     | Measured                                                                                                                               | Result                        |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| NFR-5: 5,000 users in 10 s                 | 2,977 users ran, 2,023 dropped by k6                                                                                                   | not delivered                 |
| NFR-6: seat map p95 < 100 ms, p99 < 300 ms | p95 6.57 s, p99 6.76 s                                                                                                                 | not met                       |
| NFR-7: hold p95 < 300 ms                   | p95 6.76 s                                                                                                                             | not met                       |
| NFR-8: lost-seat 409 p95 < 500 ms          | p95 6.77 s                                                                                                                             | not met                       |
| NFR-9: at least 500 requests/s             | 289.9 requests/s average over the whole run (not a peak)                                                                               | not met in this run           |
| NFR-10: unexpected errors < 1%             | 0 of 6,176 requests failed. The 2,023 dropped users are not counted by k6 as errors                                                    | met for the requests that ran |
| NFR-14: expired holds released within 10 s | not measured. No hold expired during the run. By design the baseline releases an expired hold only when someone tries that seat (D-28) | not met by design             |

### Audit results (`npm run loadtest:audit`)

17 passed, 0 failed, 2 skipped (Redis half of NFR-4 until M4, notification check until M6). Exit code 0.

| Cross-check              | Values                                                                                          | Agree |
| ------------------------ | ----------------------------------------------------------------------------------------------- | ----- |
| Holds vs active bookings | `holds_ok` 200 = pending 2 + confirmed 198                                                      | yes   |
| Confirmed payments       | `pays_confirmed` 198 = confirmed bookings 198 = succeeded payments 198 = mock `chargeCount` 198 | yes   |
| Declined payments        | `pays_declined` 24 = failed payment rows 24                                                     | yes   |
| Money                    | mock charged 99,000 rupees = 198 × 500. Refunds 0                                               | yes   |
| NFR-1                    | 0 seats with 2 or more active bookings. 198 confirmed bookings for 200 seats                    | yes   |

222 payment attempts for 200 users means 22 users retried after a first decline. Two of them were declined twice and kept a pending hold. This is derived from the counters.

### What held and what broke

Held:

- No double booking (NFR-1). All 200 seats ended as confirmed or pending.
- The database and the mock ledger agree on every charge.
- k6 counted no failed request.

Broke:

- The system could not serve the arrival rate. k6 reached its 2,000 VU cap and dropped 2,023 of 5,000 users (40.5%).
- Every request type took several seconds, including seat map reads and conflict answers. Users who lost a seat waited about 3.65 s on median for the 409.
- The cause of the latency was not measured in B1. In this design every hold attempt, including a loser's, runs a delete and an insert in PostgreSQL, and the pool has 10 connections (D-18, D-28).

### What B1 did not test

- Unknown charge result (202), seat lost during payment, a hold swept while its owner pays, and failed refunds did not happen in this run. The baseline gaps for NFR-2 and NFR-3 (D-26 to D-28) are therefore not shown by this audit.
- Cancel is not part of the stampede.

### Limits of this measurement

- One run. No repeat, so there is no spread to report.
- k6, the app and Docker share the CPU and memory of one 12 GB machine (D-25).
- The app ran in development mode with a request log line per request at info level.
- Part of the app terminal log was not available (terminal scroll limit), so the k6 result is the evidence for errors.

### Comparing with B2 to B4

Use the same scenario. For each run record `dropped_iterations`, `holds_ok + holds_conflict + holds_error` (not `iterations`), the p95 and p99 values above, and the audit result. Compare latency only together with `dropped_iterations`, because a run that serves more users is under more load.

## B2: Redis holds and seat-map cache, seat map and hold only

Purpose: compare the Redis hold and the cached seat map with B1. There is no pay phase (D-41).

| Item         | Value                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Date         | 2026-12-24 (India Standard Time, UTC+05:30)                                                                                           |
| k6 run       | started 16:07:03, scenario ran for 10.0 s                                                                                             |
| Audit run    | 16:07:16                                                                                                                              |
| Code version | commit `c8cf256`                                                                                                                      |
| Machine      | Same as "Test machine (A-6)" above                                                                                                    |
| Load tool    | k6 v2.4.0 on Windows (D-25)                                                                                                           |
| App          | 1 copy on the host with `npm run dev`, port 3000, database pool max 10, log level info (one request log line per request)             |
| Database     | PostgreSQL 16 in Docker. 5,001 users. Event 1: 200 seats                                                                              |
| Redis        | Redis 8 in Docker, no persistence (D-32), restarted before the run, only `redis:boot` present                                         |
| Rate limits  | Per IP raised to 100000/s in `.env` (A-5). Per user 20/s (default)                                                                    |
| Hold life    | 300 s (default)                                                                                                                       |
| Before k6    | 5,000 tokens created through signup/login (393 s, users already existed), then 250 parallel `GET /api/events/1` to check the IP limit |

### Scenario

5,000 users start evenly over 10 s (500 per second, open model), with 500 to 2,000 VUs allowed. Each user views the seat map and tries to hold one seat on `POST /api/holds`. The seat comes from the same formula as B1 (`loadtest/seats.js`).

### Commands

```powershell
# Tokens (repo root, app running)
npm run loadtest:users

# Reset mock and Redis (repo root), then wait until redis:boot exists
curl.exe -s -X POST http://127.0.0.1:4000/admin/reset
docker compose restart redis
docker compose exec -T redis redis-cli EXISTS redis:boot

# Stampede (repo root). bookings, payments, refunds, idempotency_keys and outbox were empty
Push-Location loadtest
k6 run stampede.js 2>&1 | Tee-Object ..\benchmarks\b2-k6-output.txt
Pop-Location

# Hold keys and audit, within 300 s of the start
docker compose exec -T redis redis-cli --scan --pattern 'hold:*'
npm run loadtest:audit | Tee-Object benchmarks\b2-audit-output.txt
```

Raw output: `benchmarks/b2-k6-output.txt` and `benchmarks/b2-audit-output.txt`. Box characters in the k6 file are garbled by the Windows console.

### k6 results

| Metric             | Value                                                             |
| ------------------ | ----------------------------------------------------------------- |
| Users that ran     | 5,000 = `holds_ok` 200 + `holds_conflict` 4,800 + `holds_error` 0 |
| Dropped iterations | 0 (k6 printed no line, and the users add up to 5,000)             |
| Iterations         | 5,001 (one extra iteration returns at once and is not a user)     |
| VUs                | 500 allocated, at most 16 active                                  |
| HTTP requests      | 10,000 (5,000 seat maps, 5,000 holds), 999.1 requests/s           |
| Failed requests    | 0.00% (0 of 10,000). No 429, no 503                               |

| Latency | Seat map | Hold (all) | Hold conflict (409) | All requests |
| ------- | -------- | ---------- | ------------------- | ------------ |
| Average | 6.09 ms  | 10.03 ms   | 9.82 ms             | 8.06 ms      |
| Median  | 5.1 ms   | 8.58 ms    | 8.49 ms             | 7.42 ms      |
| p90     | 9.65 ms  | 15.69 ms   | 15.18 ms            | 12.58 ms     |
| p95     | 12.11 ms | 18.54 ms   | 18.07 ms            | 16.36 ms     |
| p99     | 17.92 ms | 24.42 ms   | 23.86 ms            | 23.19 ms     |
| Max     | 55.74 ms | 40.81 ms   | 40.32 ms            | 55.74 ms     |

### Targets

| Target                                     | Measured                        | Result                                                                                                       |
| ------------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| NFR-5: 5,000 users in 10 s                 | 5,000 ran, 0 dropped            | delivered (seat map and hold only)                                                                           |
| NFR-6: seat map p95 < 100 ms, p99 < 300 ms | p95 12.11 ms, p99 17.92 ms      | met                                                                                                          |
| NFR-7: hold p95 < 300 ms                   | p95 18.54 ms                    | met                                                                                                          |
| NFR-8: lost-seat 409 p95 < 500 ms          | p95 18.07 ms                    | met                                                                                                          |
| NFR-9: at least 500 requests/s             | 999.1 requests/s over 10 s      | met for this workload. The script sets the rate, so this is not the maximum                                  |
| NFR-10: unexpected errors < 1%             | 0 of 10,000                     | met                                                                                                          |
| NFR-14: expired holds released within 10 s | no hold expired during this run | not measured here. A separate single test with a 6 s hold saw the key gone at 6.0 s (resolution about 0.5 s) |

### Audit and cross-checks

Audit: 21 passed, 0 failed, 1 skipped (notification check until M6).

| Cross-check | Values                                                  | Agree |
| ----------- | ------------------------------------------------------- | ----- |
| Users       | 200 + 4,800 + 0 = 5,000                                 | yes   |
| Redis holds | 200 `hold:*` keys, `holds_ok` 200, 200 seats in event 1 | yes   |
| Hold life   | `hold:1:1` TTL 289 s, read shortly after the run        | yes   |
| Money       | 0 charges, 0 refunds, 0 bookings (no pay phase)         | yes   |

### Compared with B1

Only these values are compared (D-41).

| Value                       | B1                       | B2                            |
| --------------------------- | ------------------------ | ----------------------------- |
| Users that ran              | 2,977                    | 5,000                         |
| Dropped iterations          | 2,023                    | 0                             |
| Seat map median / p95 / p99 | 3.72 s / 6.57 s / 6.76 s | 5.1 ms / 12.11 ms / 17.92 ms  |
| Hold median / p95 / p99     | 3.62 s / 6.76 s / 6.89 s | 8.58 ms / 18.54 ms / 24.42 ms |
| 409 median / p95 / p99      | 3.65 s / 6.77 s / 6.89 s | 8.49 ms / 18.07 ms / 23.86 ms |

### What held and what broke

Held: every user got an answer, all 200 seats were held, and the hold count in Redis matched k6. No target that this run measured was missed. Nothing was seen to break.

### What B2 did not test

- No payment, booking or cancel. The audit checks on active bookings passed with 0 bookings, so they test little here.
- No hold expiry, no Redis restart during load, and 1 app copy only.

### Limits of this measurement

- One run, so there is no spread to report.
- k6, the app and Docker share one 12 GB machine (D-25).
- B1 and B2 differ in more than one way (Redis holds, seat-map cache, no pay phase), and the cause of the B1 latency was not measured. The improvement cannot be assigned to one change.

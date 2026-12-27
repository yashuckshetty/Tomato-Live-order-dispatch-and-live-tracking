# Tomato Live

Order dispatch and live tracking backend for a food delivery service. When food is ready, the nearest free rider gets an offer within about a second. An order never goes to two riders, a rider never exceeds capacity, and the customer watches the rider move with a live ETA.

- **Live URL:** https://tomato-live-order-dispatch-and-live-trackin-production-d545d205.up.railway.app
- **API docs:** [/docs](https://tomato-live-order-dispatch-and-live-trackin-production-d545d205.up.railway.app/docs), and server health with load figures at [/health](https://tomato-live-order-dispatch-and-live-trackin-production-d545d205.up.railway.app/health)
- [ARCHITECTURE.md](ARCHITECTURE.md): diagram, data model, trade-offs
- [ASSUMPTIONS.md](ASSUMPTIONS.md): how open points in the brief were settled, with accepted request formats
- [WALKTHROUGH.md](WALKTHROUGH.md): how it works and why, feature by feature

**Stack:** Node.js 22, TypeScript, Fastify, PostgreSQL, Redis, BullMQ, Zod, Vitest.

## Test logins

These work on the live URL. Log in with `POST /api/auth/login`.

| Role | Email | Password |
|---|---|---|
| Customer | `customer@example.com` | `tomato-demo` |
| Restaurant | `restaurant@example.com` | `tomato-demo` |
| Rider (capacity 2) | `rider@example.com` | `tomato-demo` |

```bash
URL=https://tomato-live-order-dispatch-and-live-trackin-production-d545d205.up.railway.app
curl -X POST $URL/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"customer@example.com","password":"tomato-demo"}'
```

The reply holds the account's `id` and `token`. The restaurant's `id` is the `restaurant_id` for an order. In `/docs`, paste the token under **Authorize**. There is no public admin login, because an admin can change any order. For many accounts at once, use `POST /api/eval/actors`.

## Feature status

| Requirement | Status | Checked by |
|---|---|---|
| M1 Auth, roles, validation, one error format | Working live | Smoke test |
| M2 State machine, idempotent orders | Working live | Smoke test |
| M3 Rider locations, offline after 60s | Working live | Smoke test |
| M4 Dispatch, 30s offers, capacity | Working live | Smoke test, 300-order simulation |
| M5 Live tracking with ETA (SSE) | Working live | Smoke test, simulation |
| M6 Signed payment webhook | Working live | Smoke test |
| M7 AI support, delay reasons | Working live | Smoke test. The ops list `/api/admin/delays` is covered by local tests only |
| G1 Race tests | Done | `npm test`, on real PostgreSQL and Redis |
| G2 Simulator | Done | Run locally and against the live URL |
| Bonus: rate limiting, batching, surge | Working live | Smoke test |

## Architecture

One deployable: HTTP API, dispatch worker and tracking gateway, on PostgreSQL and Redis. PostgreSQL holds the truth. Queue jobs are only signals: if one is lost, a sweep finds the work in PostgreSQL within about a second. The diagram, data model and trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Run it locally

You need Node 22 and Docker.

```bash
docker compose up -d --wait     # PostgreSQL and Redis
npm install
cp .env.example .env            # then fill in JWT_SECRET and PAYMENT_WEBHOOK_SECRET
npm run build
node --env-file=.env dist/main.js
```

Open http://localhost:3000/docs. The tables are created on startup.

## Test it

```bash
npm test                                                    # integration tests on real PostgreSQL and Redis
node --env-file=.env --import tsx scripts/smoke.ts          # the public contract, with the real 30s and 60s timeouts
node --env-file=.env --import tsx scripts/simulate.ts --db  # 200 orders, 100 moving riders, then a database audit
node --env-file=.env --import tsx scripts/simulate.ts --db --orders 300 --seconds 120
```

The smoke test and simulator need `EVAL_HOOKS_ENABLED=true` on the server. Set `BASE_URL` to run them against a deployment, and leave out `--db` there. The simulated riders ignore and decline some offers, tap accept twice, accept late, and try to take each other's offers.

Measured on one developer laptop, with the server, databases and simulator all on it:

| Run | Delivered | Double assignments | Riders over capacity | READY to first offer seen |
|---|---|---|---|---|
| 200 orders in 45s, 100 riders | 200 | 0 | 0 | p50 0.5s, p95 1.0s |
| 300 orders in 120s, 100 riders | 300 | 0 | 0 | p50 0.5s, p95 1.0s |

Simulated riders check for offers once a second, so most of that time is waiting for their next check.

Measured on the live URL (Railway's free plan), 300 orders in 120s with 100 riders, on 27 December 2026. All features were on, and PostgreSQL restarted in the middle of the run:

| Measure | Result |
|---|---|
| Delivered | 300 of 300, no double assignments, no rider over capacity |
| READY to first offer, by the server's clock | p50 46 ms, p95 113 ms, max 391 ms |
| Time inside the server, 14,823 requests | p50 21 ms, p95 83 ms, p99 152 ms |
| Server faults | 0 |

Every response carries a `Server-Timing` header with the time spent inside the server, which separates a slow server from a slow network. The test client sends all HTTPS requests over one HTTP/2 connection, because opening hundreds of connections at once overloads a home network.

## API

Send `Authorization: Bearer <token>`. Every error looks like `{"error": {"code", "message", "details?"}}`.

| Endpoint | Who | What |
|---|---|---|
| `POST /api/auth/register`, `/login` | anyone | Get a token (never for the admin role) |
| `POST /api/orders` | customer | Place an order; needs an `Idempotency-Key` header |
| `GET /api/orders/:id` | the order's people | Order with ETA |
| `POST /api/orders/:id/status` | depends on the move | `{"status": "READY"}` |
| `GET /api/orders/:id/track` | its customer, admin | Live stream (SSE) |
| `POST /api/payments/webhook` | payment provider | Signed with `X-Signature` |
| `POST /api/riders/:id/location` | that rider | `{"lat", "lng"}` |
| `GET /api/riders/:id/offers` | that rider | Open offers |
| `GET /api/riders/:id/route` | that rider | Next stops in order, with arrival estimates |
| `POST /api/riders/:id/offers/:offerId/accept`, `/decline` | that rider | Answer an offer |
| `POST /api/support/ask` | customer, admin | `{"question", "order_id?"}` |
| `GET /api/admin/delays` | admin | Delay reasons across active orders |
| `POST /api/eval/actors` | anyone, if enabled | Test hook |

### Tracking events

```bash
curl -N -H "Authorization: Bearer $TOKEN" $URL/api/orders/$ID/track
```

| Event | When | Data |
|---|---|---|
| `snapshot` | Once, on connect | The order, `rider_location`, `eta` |
| `status` | The status changes or a rider is assigned | `order_id`, `status`, `rider_id`, `at` |
| `location` | Every ping of the assigned rider | `order_id`, `rider_id`, `lat`, `lng`, `at` |
| `eta` | After each of the above, and every 15 seconds | `eta_minutes`, `eta_at`, the parts, `notes` |

The stream ends after DELIVERED or CANCELLED.

## Rate limits

| Requests | Counted per | At once | Refill |
|---|---|---|---|
| Rider location | rider | 100 | 10 per second |
| Create an order | customer | 600 | 10 per second |
| Support question | user | 100 | 1 per second |
| Everything else with a token | user | 3,000 | 300 per second |
| Register and login | IP | 300 | 5 per second |
| Login | IP and email | 10 | 1 every 5 seconds |

Over the limit: `429 RATE_LIMITED` with `Retry-After`. Replies carry `X-RateLimit-Limit` and `X-RateLimit-Remaining`. `/health`, `/docs`, the payment webhook and the eval hook have no limit. `/health` lists the switched-on features.

## Batching

Two orders go to one rider on one route when the pickups are within 300 m of each other, the drop-offs are within 1.5 km of each other, the rider has not collected the first order yet, and the rider has a free slot. That rider is preferred only if at most 300 m further from the restaurant than the nearest free rider; otherwise the nearest rider gets the order as usual.

Both orders then carry the same `batch_id`. `GET /api/riders/:id/route` lists the stops, and each customer's ETA includes the stops that come before theirs. A batch never has more than two orders.

## Surge

If no rider within 5 km has a free slot and at least 5 orders are waiting in that area, the search widens to 8 km. The nearest rider there gets the offer, marked `surge: true`. The surge ends when fewer than 5 are left waiting. Riders inside the normal radius always come first, and capacity rules do not change.

## Environment variables

| Name | Default | |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | required | |
| `JWT_SECRET` | required | At least 32 characters |
| `PAYMENT_WEBHOOK_SECRET` | required | Shared with the payment provider |
| `EVAL_HOOKS_ENABLED` | `false` | Turns on `/api/eval/actors`, which gives tokens to anyone |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | none | Creates the admin at startup |
| `DISPATCH_RADIUS_M` | `5000` | |
| `OFFER_TTL_SECONDS` | `30` | |
| `RATE_LIMIT_ENABLED` | `true` | See Rate limits |
| `BATCHING_ENABLED` | `true` | See Batching |
| `SURGE_ENABLED`, `SURGE_RADIUS_M` | `true`, `8000` | See Surge |
| `RIDER_OFFLINE_SECONDS` | `60` | |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | no key, Groq | Without a key, support answers use templates. `LLM_MODEL` is a comma-separated list, tried in order |
| `PORT`, `LOG_LEVEL`, `DB_POOL_SIZE` | `3000`, `info`, `15` | |

## Trade-offs and known limits

- **Offers go to one rider at a time.** This is fair and simple, but an ignored offer costs 30 seconds.
- **"Nearest" is straight-line distance**, not road distance. The ETA assumes 20 km/h and ignores traffic.
- **Item prices come from the client**, because the brief has no menu endpoint.
- **A rider who accepts and then disappears** is flagged for ops, but the order is not reassigned.
- **No location history is kept.** Only the latest position is stored.
- **Refunds are only marked** as due.
- **The live demo runs on a free plan.** The host puts PostgreSQL to sleep every few minutes; requests wait while it wakes, usually a second or two. Redis has no disk there, so a Redis restart forgets rider positions until the next ping. Orders are safe in PostgreSQL.

## AI usage log

AI tools are allowed in this round. This project was built with **Claude Code** (model Claude Opus 5.6).

| Stage | What the AI did | What I did |
|---|---|---|
| Planning | Analysed the brief, proposed the design and schema | Set the requirements and working rules, approved the plan |
| Code | Wrote the application code | Set the order of work: core first, then the bonuses |
| Tests | Wrote the tests, simulator and smoke test, and ran them | Required real databases, live runs and honest results |
| Deployment | Prepared the Dockerfile, diagnosed problems on the live server | Set up Railway, the databases and the secrets |
| Docs | Wrote these documents | |

Bugs that testing exposed in the AI's own code, and that were then fixed:

- Abandoned orders were retried so often that new orders waited too long.
- A database restart crashed the app, and later still caused 503 errors under load.
- Parallel accepts by one rider could deadlock after batching was added.
- The first support limit was too low for normal use.

In the product itself, the LLM (Groq, with a template as fallback) only writes the wording of support answers. Status, ETA and delay reason always come from the database and fixed rules.

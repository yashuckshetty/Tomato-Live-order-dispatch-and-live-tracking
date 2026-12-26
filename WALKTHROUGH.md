# Walkthrough guide

## Where things are

| Feature | Files |
|---|---|
| Startup, plugins, error format | `src/main.ts`, `src/app.ts`, `src/errors.ts` |
| Tables and constraints | `db/schema.sql` |
| M1 Auth and roles | `src/modules/auth/` |
| M2 State machine, idempotency | `src/modules/orders/stateMachine.ts`, `service.ts`, `input.ts` |
| M3 Locations | `src/modules/riders/locations.ts` |
| M4 Dispatch | `src/modules/dispatch/service.ts` (logic), `slots.ts` (capacity), `queue.ts`, `worker.ts` |
| M5 Tracking and ETA | `src/modules/tracking/` |
| M6 Payments | `src/modules/payments/` |
| M7 Support | `src/modules/support/`: `delay.ts` (rules), `answer.ts` (tools and fact check), `llm.ts`, `routes.ts` |
| Test hooks | `src/modules/eval/routes.ts` |

## One order, start to finish

1. `POST /api/orders` claims the idempotency key and inserts the order in one transaction.
2. The signed webhook marks it paid. The restaurant moves it to ACCEPTED, then READY.
3. The READY request commits `next_dispatch_at = now` and adds a `wake` job. It does not look for a rider.
4. A worker locks the next due order, asks Redis for nearby online riders, takes a capacity slot and inserts an offer. It also schedules an `expire-offer` job for 30 seconds later.
5. The rider accepts. The order gets `rider_id`, and an event goes out over Redis pub/sub.
6. Every ping updates Redis and sends `location` and `eta` events to the customers of the orders that rider is carrying.

## The three questions the brief promises

### How do you prevent double assignment?
There are four layers, and the last one is in the database.

1. Workers take orders with `FOR UPDATE SKIP LOCKED`, so two workers never handle one order at the same time.
2. Making an offer sets `next_dispatch_at = 'infinity'` in the same transaction. The order is no longer due, so no other worker picks it up.
3. Accepting locks the order row, then checks that the offer is pending and not expired, and that the order is READY with no rider.
4. Two unique indexes allow at most one pending and one accepted offer per order. If the code above had a bug, Postgres would refuse the second row.

**Capacity** works the same way. An offer reserves a slot with `UPDATE riders SET load = load + 1 WHERE load < capacity`. That is one atomic statement, so two workers cannot both take the last slot, and a `CHECK` constraint backs it up.

**Deadlocks:** every transaction locks the order first and the rider second.

### What happens when a rider accepts after the timeout?
They get `409 OFFER_EXPIRED`, and nothing changes.

- The accept checks `expires_at` itself, so it does not matter whether the expiry job has run yet.
- The check uses `clock_timestamp()` after getting the lock. `now()` is fixed when the transaction starts, so an accept that waited for the lock past the deadline would wrongly succeed. `tests/dispatch-timeouts.test.ts` covers exactly this case.
- If accept and expiry happen at the same moment, both want the order lock. One goes first and the other sees the result.

### How do location writes scale?
- A ping is one round trip to Redis and writes nothing to Postgres. Each ping replaces the last, so memory grows with riders, not with pings.
- 100 riders every 5 seconds is 20 pings per second. One instance on a laptop, sharing it with the databases and the load generator, took about 3,200 pings per second (p95 60 ms, 100 parallel clients, `scripts/bench-pings.ts`). At one ping per 5 seconds, that is roughly 16,000 riders. The hosted server will differ.
- The orders a rider is carrying are cached for 5 seconds, so pings rarely read Postgres.
- **Next steps, in order:** add API instances, since they hold no state. Then split the GEO set by city or map cell, so that riders spread over several Redis nodes. Then collect pings for a moment and write them in batches.
- **What we give up:** no location history. If that were needed, pings would also go to a stream and be stored in bulk.

## What breaks first at 10x load?
50,000 orders a day averages 0.6 per second, or a few per second at peak. At 10 times that:

1. **Postgres connections and row locks** go first. Each dispatch is a short transaction and each instance has 15 connections. Fix: PgBouncer, and dispatch split by city zone.
2. **Retries of waiting orders** get expensive if thousands wait at once, because each one runs its own GEO query. They back off to 30 seconds, but every order is still handled alone. Fix: match a zone's waiting orders and free riders in one batch.
3. **Open SSE connections** use memory in each instance. Fix: move the tracking module to its own instances. It already works through Redis pub/sub, so nothing else changes.

## Other likely questions

**Why BullMQ if Postgres holds the truth?** The queue makes dispatch fast, and Postgres makes it correct. A sweep every second finds anything the queue lost. This is tested by disabling the queue.

**What if the server dies right after committing READY?** `next_dispatch_at` is already saved, so the next sweep on any instance picks the order up.

**Why is the webhook signature checked on raw bytes?** Parsing and re-writing JSON can change spaces or key order, and then the HMAC would not match.

**Why a constant-time compare?** A normal compare stops at the first wrong character, and that timing can help an attacker guess the signature.

**Can a customer trick the AI into a false status?** The tool takes no arguments and is bound to an order already checked to be the caller's. The reply is then compared with the facts. A contradiction, or a number that did not come from the tool, means the template answer is sent instead. The `status` field never comes from the model.

**Weak spot of that check?** It uses word patterns, so an unusual phrasing could get past it. The structured fields next to the text are always correct.

**How does rate limiting work, and why per user?** `src/rateLimit.ts`. Each user has an allowance (burst) that refills at a steady rate. Redis stores one number per user and rule: the time at which the allowance will be full again. A Lua script reads and updates it in one step, so parallel requests, even on different instances, cannot both take the last slot. The key is the user id from the verified token, because 100 riders in one office share an IP and must not block each other. Only register and login use the IP, because nobody is logged in yet. The IP comes from `X-Real-IP`, which the host's proxy sets; a client can write its own `X-Forwarded-For`.

**What if Redis fails while checking a limit?** The request is allowed after 0.3 seconds ("fail open"). A limiter protects the service, so it should not become a reason for the service to stop. The cost is that there is no limit during that time.

**How does batching work, and how is a batch kept to two orders?** `src/modules/dispatch/batching.ts`. When dispatch looks for a rider, riders who can add the order to their route move to the front of the list, but only if they are at most 300 m further away than the nearest one. Capacity is still taken with the same conditional UPDATE, so batching cannot overload anyone. The pair is formed when the rider accepts: the rider row is locked, so two accepts by one rider take turns, and an order joins only while its `batch_id` is still empty.

**What went wrong while building it?** The race test found a deadlock. Setting `orders.rider_id` makes Postgres take a shared lock on the rider row for the foreign key. Two accepts each held that shared lock and then asked for `FOR UPDATE`, so each waited for the other. `FOR NO KEY UPDATE` still makes accepts take turns, but does not conflict with the foreign key lock.

**What does batching cost?** The second customer waits for the first delivery, usually a few minutes, and their ETA says so. In return, one rider does the work of two.

**What does surge-aware assignment do?** `src/modules/dispatch/surge.ts`. It runs only after the normal search has found nobody free. If at least 5 orders are waiting in the area, the same search runs again with an 8 km radius instead of 5 km. The minimum of 5 stops one unlucky order from pulling in a rider from far away when a nearby one will soon be free. The cost is a longer trip to the restaurant, which is better than food waiting with no rider at all.

**What happens when the AI provider's free quota runs out?** Free limits are small: about 10 requests a minute and 100 a day for each model. A question costs two requests, one to call the tool and one to answer. A model that replies 429 is skipped until the time it names, and the next model in `LLM_MODEL` is tried. If all are limited, the customer gets the template answer. `source` and `fallback_reason` show which path was taken.

**What if Postgres restarts?** The free host puts the database to sleep every few minutes, so this happens in practice. The handling is in `src/db.ts`. If a connection is lost before COMMIT, the transaction was rolled back, so it runs again, for up to 12 seconds. If it is lost during COMMIT, we cannot tell from the broken connection whether the change was saved. So each transaction reads its own id first, and afterwards we ask Postgres over a new connection what became of that id (`pg_xact_status`): if committed, the result is returned; if not, it runs again. Either way the change happens exactly once. Every query also has a 2.5 second limit, because a sleeping database can leave a connection dead without closing it, and a query on it would wait forever. Only if all this fails does the client get 503. `tests/database-restart.test.ts` kills connections while orders flow, freezes them, and cuts them exactly at COMMIT.

**What did the live tests find that local tests did not?** Four bugs. About 200 abandoned test orders, retried every 2 seconds and oldest first, starved the newest ones; see the next answer. A database restart crashed the app, because losing a connection in use emits an error event that nothing listened to. An empty POST sent over HTTP/2 got a 415, because the proxy forwards it as an empty chunked body. And the AI's free quota ran out after three questions, because each question used three requests.

**How do you stop old orders from blocking new ones, and new ones from overtaking old ones?** New orders, and orders whose situation just changed, go first, oldest first. Orders that found no rider last time come after them, once per pass, and retry less often as they age (2 to 30 seconds). When a rider becomes available, `retryOrdersNear` moves the oldest orders waiting near that rider to the front. `tests/dispatch-backlog.test.ts` runs this with 3,000 hopeless orders. The gap: if a rider who is already online drives into range of a waiting order, a new order there can get that rider first.

**How is the ETA computed?** Remaining prep, plus rider to restaurant, plus restaurant to drop-off, plus 2 minutes for handover. Travel is straight-line distance x 1.3 at 20 km/h. It is a rough estimate and ignores traffic. A routing service would replace `travelSeconds`.

**Why subscribe before reading the snapshot?** The other way round, a change between the two would be lost.

**What if a pub/sub message is lost?** Each open stream re-reads the order every 15 seconds and sends anything it missed.

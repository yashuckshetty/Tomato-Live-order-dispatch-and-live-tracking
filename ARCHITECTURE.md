# Architecture

One Node.js process holds the API, the dispatch worker and the tracking gateway as separate modules. PostgreSQL holds the truth. Redis holds rider positions, the job queue, pub/sub and rate limits.

## Diagram

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|status| API
  P[Payment provider] -->|signed webhook| API
  D[Rider] -->|pings, accept| API
  subgraph App[One deployable]
    API[HTTP API]
    W[Dispatch worker and 1s sweep]
    T[Tracking gateway, SSE]
  end
  API -->|orders, offers| PG[(PostgreSQL)]
  API -->|wake job| Q[(Redis: BullMQ)]
  Q --> W
  W -->|locks, slots, offers| PG
  API -->|pings| G[(Redis: GEO)]
  W -->|nearest online riders| G
  API -->|events| PS[(Redis: pub/sub)]
  PS --> T
  T -->|status, location, ETA| C
  API -->|question and one read-only tool| L[LLM provider]
```

## Modules

| Module | Job |
|---|---|
| `auth` | JWT, roles, register and login |
| `orders` | State machine, idempotent creation |
| `payments` | Signed webhook |
| `riders` | Pings, online check, nearest riders |
| `dispatch` | Queue, worker, offers, capacity, batching, surge |
| `tracking` | SSE stream, ETA, route planning |
| `support` | Delay reasons by rules, LLM answers checked against the facts |
| `eval` | Test hook, only with `EVAL_HOOKS_ENABLED=true` |

## From READY to a rider

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant A as API
  participant DB as PostgreSQL
  participant W as Worker
  participant G as Redis GEO
  participant D as Rider
  R->>A: status READY
  A->>DB: save status, next_dispatch_at = now
  A-->>R: 200
  A->>W: wake job
  W->>DB: lock the next due order (SKIP LOCKED)
  W->>G: nearest online riders
  W->>DB: take a slot, insert the offer, commit
  D->>A: accept
  A->>DB: lock the order, check the offer, set the rider
  A-->>D: 200, or 409 OFFER_EXPIRED after 30s
```

The request never looks for a rider. If the wake job is lost, a sweep every second finds the order through `next_dispatch_at`.

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "same id"
  users ||--o| riders : "same id"
  users ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders |o--o{ orders : carries
  orders ||--o{ offers : "offered in"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : logs
  orders ||--o{ payment_events : "paid by"
  users ||--o{ idempotency_keys : sends
```

The full definition is in [db/schema.sql](db/schema.sql). These rules are enforced by the database itself:

| Rule | How |
|---|---|
| One open offer per order | Unique partial index on `offers(order_id)` where pending |
| One rider per order | Unique partial index on `offers(order_id)` where accepted |
| Never over capacity | `CHECK (load >= 0 AND load <= capacity)` on `riders` |
| No duplicate orders | Primary key `(customer_id, key)` on `idempotency_keys` |
| A payment event counts once | Primary key on `payment_events.id` |

`riders.load` counts open offers plus carried orders, so an offer already reserves its slot.

In Redis:

| Key | Holds |
|---|---|
| `riders:geo` | Position of every online rider, for "who is nearest" |
| `riders:seen` | Time of the last ping, for "who is online" |
| `rider:<id>` | Exact last position |
| `limit:<rule>:<user>` | Rate limit state |

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| One process with modules | Simple to deploy and reason about | API and worker share one CPU |
| PostgreSQL as truth, queue as signal | A lost or repeated job does no harm | One small query every second |
| Locations only in Redis | A ping never writes to PostgreSQL | No history; positions are lost if Redis restarts, until the next ping |
| One offer at a time | Clear and fair, no race between riders | An ignored offer costs 30 seconds |
| SSE instead of WebSocket | Plain HTTP, browsers reconnect by themselves | One direction only, which is all tracking needs |
| Straight-line distance for "nearest" and ETA | No map service needed | Ignores roads and traffic |
| Rules decide the delay reason, the LLM only writes the text | A status is never invented | Answers are less flexible |
| Rate limits allow requests when Redis fails | The limiter cannot cause an outage | No limits during that time |

More detail, including what breaks first at 10 times the load, is in [WALKTHROUGH.md](WALKTHROUGH.md).

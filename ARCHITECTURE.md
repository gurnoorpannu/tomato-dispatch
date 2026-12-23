# Architecture

How Tomato Dispatch works inside. The [README](README.md) covers running it, the API and the measurements;
[DECISIONS.md](DECISIONS.md) covers why we chose this design and what broke on the way.

## The problem in one paragraph

50,000 orders a day is less than one per second on average, so volume is not the hard part. The hard part is that many
things happen to the same order and the same rider at once: two workers dispatch one order, two orders want one rider's
last slot, a rider accepts in the same millisecond as the offer runs out. The design therefore puts every decision
about ownership in one place that can settle races, Postgres, and keeps everything else fast and replaceable.

## Components

```mermaid
flowchart LR
  subgraph Clients
    C[Customer]
    K[Restaurant]
    R[Rider]
    P[Payment provider]
  end
  subgraph "One deployable"
    API[Order, rider and support API]
    HOOK[Webhook handler]
    SSE[SSE gateway]
    W[Dispatch worker]
    S[Sweeper, every second]
  end
  PG[(Postgres: orders, offers, riders, events)]
  RD[(Redis: positions, queue, pub/sub)]
  LLM[Language model]

  C & K & R --> API
  P --> HOOK
  API & HOOK & W & S --> PG
  API -->|ping, enqueue, publish| RD
  RD -->|jobs| W
  S -->|orders without an offer| RD
  RD -->|updates| SSE --> C
  API -.->|support questions only| LLM
```

| Module | Responsibility |
|---|---|
| [app.ts](src/app.ts) | Routes, roles, rate limits, the one error format, OpenAPI |
| [auth.ts](src/auth.ts), [schemas.ts](src/schemas.ts) | Accounts and JWT; validation of every request |
| [orders.ts](src/orders.ts) | State machine, idempotent creation, order view |
| [payments.ts](src/payments.ts) | Webhook signature, replay protection, marking orders paid |
| [locations.ts](src/locations.ts) | Pings, nearest-rider search, online and offline |
| [dispatch.ts](src/dispatch.ts) | Choosing riders, offers, accept, decline, expiry, sweeper |
| [queue.ts](src/queue.ts) | BullMQ jobs: dispatch an order, expire an offer |
| [tracking.ts](src/tracking.ts), [sse.ts](src/sse.ts) | Publishing updates; streaming them to customers |
| [geo.ts](src/geo.ts) | Distance and ETA |
| [delays.ts](src/delays.ts), [support.ts](src/support.ts) | Delay reasons; AI support on top of them |
| [ops.ts](src/ops.ts) | Recount of the dispatch guarantees |
| [demo.ts](src/demo.ts), [live.ts](src/live.ts), [roads.ts](src/roads.ts), [web/](src/web) | The live map and its demo traffic. Nothing above depends on them |

`ROLE=all` (the default) runs everything in one process. `ROLE=api` and `ROLE=worker` run the same code as two services.

## Where each fact lives

| Data | Store | If it is lost |
|---|---|---|
| Orders, offers, rider load, payments, history | Postgres | It must not be. This is the source of truth |
| Rider position (`riders:geo`) and last ping (`riders:seen`) | Redis | Back with each rider's next ping, about 5 seconds |
| A rider's current orders (`rider:{id}:active`, 20 s) | Redis | Read from Postgres again |
| Dispatch and expiry jobs | Redis (BullMQ) | The sweeper finds the same work in Postgres |
| Tracking updates | Redis pub/sub | The next message carries the full picture |

## Life of an order

```mermaid
sequenceDiagram
  participant C as Customer
  participant K as Restaurant
  participant A as API
  participant PG as Postgres
  participant Q as Queue
  participant W as Worker
  participant R as Rider
  C->>A: POST /api/orders (Idempotency-Key)
  A->>PG: insert order, status PLACED
  Note over A,PG: Payment webhook arrives: verify signature, mark PAID
  K->>A: ACCEPTED (refused unless PAID), later READY
  A->>PG: change status
  A->>Q: dispatch job
  A-->>K: 200, without waiting for dispatch
  Q->>W: dispatch job
  W->>PG: reserve a slot and create the offer, one transaction
  W->>Q: expiry job, 30 seconds from now
  R->>A: GET offers, then accept
  A->>PG: set rider_id if it is still empty
  R->>A: PICKED_UP, location pings, DELIVERED
  A-->>C: status, position and ETA over SSE
```

### State machine

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant, once paid
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  READY --> CANCELLED: restaurant only
  DELIVERED --> [*]
  CANCELLED --> [*]
```

All transitions are one table in [orders.ts](src/orders.ts): from, to, and who may do it. Anything not in it is refused.
The order row is locked while a change is checked and written. Two `CHECK` constraints back this up in the database:
no order moves past PLACED unpaid, and none is picked up without a rider.

**Creating an order twice is not possible.** `(customer_id, idempotency_key)` is unique. When the same request arrives
several times at once, one insert wins and the others return that order. A hash of the body detects a key that is reused for
a different order.

## Dispatch

### Choosing a rider

1. Ask Redis for riders within 5 km of the restaurant and drop those silent for 60 seconds. If orders pile up in the
   area, search 8 km.
2. Drop riders without a free slot, and those who let this same order lapse in the last 15 seconds.
3. Sort: not asked about this order yet, then riders whose pings are recent, then nearest. A rider already collecting
   from the same restaurant gets a head start of 1.5 km if the two drops are within 2 km of each other.
4. In one transaction: lock the order, check that it still needs a rider, take a slot from the rider, create the offer.
   If another order took the slot in the meantime, choose again.

Every decision is saved with its candidates and is readable at `GET /api/orders/:id/dispatch`.

### Life of an offer

```mermaid
stateDiagram-v2
  [*] --> PENDING: slot reserved
  PENDING --> ACCEPTED: within 30 seconds
  PENDING --> EXPIRED: slot freed, next rider
  PENDING --> DECLINED: slot freed, next rider
  PENDING --> CANCELLED: order cancelled
  ACCEPTED --> CANCELLED: rider vanished before pickup
```

### Why two riders cannot get one order

| Race | What settles it |
|---|---|
| Two workers dispatch the same order | Row lock on the order, and a unique index: one `PENDING` offer per order |
| Two orders want a rider's last slot | `UPDATE riders SET load = load + 1 WHERE load < capacity`: one succeeds, the other picks again |
| Accept and expiry at the same moment | Both lock the order and the offer, so one goes first and the other sees the result |
| Accept arrives before the expiry job ran, but after 30 seconds | The deadline is checked with the database clock inside the transaction: `409 OFFER_EXPIRED` |
| A rider's app sends accept twice | The second call gets the same success answer |
| A bug in the code above | A unique index allows one `ACCEPTED` offer per order, and `CHECK (load <= capacity)` stops overloading |

Locks are always taken in the order *order, offer, rider*, and no transaction holds two riders. That rules out deadlocks
between dispatches.

`load` counts live offers as well as orders in hand. A rider can therefore always honour an offer they were shown. The
price is that an ignored offer holds a slot for up to 30 seconds.

### Nothing gets stuck

Saving an order as READY and adding a job are two systems, and a crash can happen between them. Every second the
[sweeper](src/dispatch.ts) asks Postgres for overdue offers and for READY orders without a rider or an offer, and
queues them again. Running a dispatch job twice is harmless, so the sweeper does not need to know what was lost.

## Locations

A ping (`POST /api/riders/:id/location`, every 5 seconds) is one Redis round trip: `GEOADD` overwrites the position,
`ZADD` the time, `GET` reads which orders the rider carries. Nothing is written to Postgres, so storage grows with the
number of riders and not with the number of pings.

Whether a rider is online is decided when it is asked, from the time of the last ping. There is no job that has to run
in time to mark them offline. A cleanup removes riders from the index after 10 minutes, only to keep it small.

## Live tracking and ETA

A ping from a rider with orders is published to one Redis channel per order. The SSE gateway subscribes to the channel
of each order being watched, so it does not matter which instance received the ping.

- It subscribes before it reads the current state, so no update falls between the two.
- Every message is a full picture (status, position, ETA). A client that missed one is right again with the next.
- Messages can overtake each other, so one with an earlier status than already sent is dropped.

The ETA follows the rider through all remaining stops: straight-line distance × 1.35 for roads, at 22 km/h, plus 90
seconds per pickup and 60 per handover. In a batch, the second customer's ETA includes the first drop. Before a rider is
assigned it adds the cooking time left and 5 minutes to find one.

## Payments

1. Check the HMAC over the raw bytes, in constant time, before anything parses the body. Signatures older than 5 minutes
   are refused.
2. In one transaction, insert the event id and mark the order paid. The id is the primary key, so a replay inserts
   nothing and changes nothing.
3. If the amount is not the order total, the transaction is rolled back with `422`, and the provider can send a correct event.

A payment that arrives after a cancellation is recorded as `REFUND_PENDING`.

## AI support

```mermaid
flowchart LR
  Q[Question] --> T[Status and delay analysis, from Postgres]
  T --> M[Model words the answer]
  M --> G{Agrees with the facts?}
  G -->|yes| A[Answer]
  G -->|no| F[Template with the same facts]
  M -.->|no key, outage, quota| F
  F --> A
```

The model never decides a fact. It gets the results of read-only tools, can call one more (the timeline), and writes one
to three sentences. The server fixes the order id, so no question can reach another customer's order. Before an answer
is sent, code checks its status, its numbers and its claims about lateness against the tool results.

Delay reasons are plain arithmetic: each step (payment, acceptance, kitchen, finding a rider, pickup, trip) is compared
with its allowance, and the one that lost the most time is the cause. Customers and ops get the same classification.

## When something fails

| Failure | What happens |
|---|---|
| The process is killed | Orders are in Postgres; the sweeper continues after the restart |
| Redis loses all its data | Riders reappear with their next ping, the sweeper refills the queue |
| Redis is down | Orders, payments and status changes work. Pings get `503` with `Retry-After`; offers and live updates wait |
| Postgres is down | `503` with `Retry-After`. Nothing is accepted that could be lost |
| The model is down or out of quota | Template answers with the same facts |
| A rider goes silent before pickup | After about 5 minutes the order goes to another rider, if one nearby is free |

The first three are tested by `scripts/crash-test.sh`, `scripts/cluster-test.sh` and `scripts/outage-test.ts`.

## Security

- JWT (HS256) with a role; each route names the roles it allows, and reading an order also requires being part of it.
- Riders can move, and answer offers for, only themselves. Admins cannot register; the only account comes from the environment.
- Prices come from the restaurant's menu, not from the customer.
- Rate limits count per signed-in user, with tighter ones on login and support.
- The test hook `/api/eval/actors` exists only with `EVAL_HOOKS=true`. It creates customers, restaurants and riders, never admins.

## Growing beyond one city

What would become the limit, in this order:

1. **API and workers:** add instances. They share nothing in memory, and `scripts/cluster-test.sh` runs two.
2. **Pings:** one instance took about 19,500 a second on a laptop, enough for some 97,000 riders at one ping per 5 seconds.
   After that, one GEO index per city, since a rider is only ever matched within a few kilometres.
3. **Postgres:** orders, offers and events could be partitioned by city or by month. Dispatch only needs READY orders,
   which small partial indexes already cover.

Known limits are listed in the [README](README.md#known-limits).

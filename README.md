# Tomato Dispatch

[![ci](https://github.com/gurnoorpannu/tomato-dispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/gurnoorpannu/tomato-dispatch/actions/workflows/ci.yml)

Backend for a food delivery service: when food is ready, the nearest free rider gets the order within
seconds, never two riders for one order, and the customer watches the rider move with a live ETA.

**Live:** [tomato-dispatch-production.up.railway.app](https://tomato-dispatch-production.up.railway.app) · [API docs](https://tomato-dispatch-production.up.railway.app/docs) · [health](https://tomato-dispatch-production.up.railway.app/health)

Node 24, TypeScript, Fastify, Postgres, Redis, BullMQ. One deployable, `/docs` for the API.

## See it

Open the [live map](https://tomato-dispatch-production.up.railway.app) and press **Run a demo**. For one to two minutes, 30 riders deliver 40 orders on a live map, next to a feed of
what the dispatcher decides and a recount of its two guarantees. The demo uses the public API with ordinary tokens
and signed webhooks. Its riders follow the real streets of Mysuru, found with A* on road data stored in this repo. The page exists only where `EVAL_HOOKS` is on, and shows shortened ids and no personal data.

## Try the API in one minute

```bash
./scripts/demo.sh https://tomato-dispatch-production.up.railway.app
```

It walks one order from checkout to delivery with curl: test users, unpaid order refused, signed webhook and
replay, live tracking, offer and accept, support question, and the reason that rider was chosen. It needs `jq`.
Pass `http://localhost:3000` to run it against a local server.

To try requests by hand, open `/docs`, run `POST /api/eval/actors`, press **Authorize** and paste a token.

## Run it locally

You need Node 24, Postgres and Redis.

```bash
npm install
createdb tomato
cp .env.example .env
npm run dev
```

Or `docker compose up --build`. The schema is created on startup.

| Command | What it does |
|---|---|
| `npm test` | Integration tests against real Postgres and Redis, including the dispatch races |
| `npm run simulate` | 200 orders and 100 moving riders over the public API, checked from the outside |
| `npm run simulate -- --orders 300 --seconds 120 --url https://tomato-dispatch-production.up.railway.app` | The evaluation load, against the live service |
| `./scripts/cluster-test.sh` | Two instances share a load run while all of Redis is wiped halfway |
| `node scripts/outage-test.ts` | Stops Redis in the middle of an order: requests must keep answering, and the waiting order must be delivered once Redis is back |
| `node scripts/bench-pings.ts` | Location pings per second on one instance |
| `./scripts/crash-test.sh` | Kills the server with `kill -9` twice during a load run and checks that nothing is lost |

## How it fits together

The full picture, with the order flow, data model and failure cases, is in [ARCHITECTURE.md](ARCHITECTURE.md). Why it is
built this way, and what broke, is in [DECISIONS.md](DECISIONS.md).

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  P[Payment provider] -->|signed webhook| API
  R[Rider] -->|ping every 5 s, accept| API
  API -->|orders, offers, events| PG[(Postgres)]
  API -->|positions| RD[(Redis GEO)]
  API -->|order is READY| Q[[BullMQ queue]]
  Q --> W[Dispatch worker]
  S[Sweeper, every second] -->|lost or waiting orders| Q
  W -->|nearest online riders| RD
  W -->|reserve slot and offer| PG
  API -->|pub/sub| SSE[SSE gateway] --> C
```

**Postgres decides, Redis is disposable.** Who owns an order, who was offered it and how full a rider is are all
decided in Postgres transactions. Redis holds positions, the queue and pub/sub. If it is emptied, riders reappear
with their next ping and the sweeper refills the queue. If it is down, orders are served from Postgres and pings get
`503` with `Retry-After`.

API and worker run together by default. `ROLE=api` and `ROLE=worker` split them.

## Measured

**On the live service**, with the load generator in India and the server in Singapore, on 23 Dec 2026: 300 orders over
120 s with 100 riders. All 300 were delivered, no call failed, and no order went to two riders. Including the network,
p95 was 191 ms to place an order, 194 ms to accept an offer and 272 ms for a ping. A rider saw an offer 0.6 s after
READY (p50; p95 1.2 s), polling about once a second.

The rest ran on an Apple Silicon laptop, with the load generator on the same machine. Every run ends with a recount of double
assignments and overloaded riders from the outside and in the database; all were zero.

| Run | Result |
|---|---|
| 200 orders, 100 riders | 200 delivered, READY to offer seen by a rider: p50 0.5 s, p95 1.1 s with riders polling about once a second |
| 300 orders in 55 s, 100 riders | 300 delivered, no failed calls, p95 11 ms or less for order, status, accept and ping calls |
| 120 orders, server killed twice with `kill -9` | 120 delivered |
| 150 orders over two instances, all of Redis wiped halfway | 150 delivered, no failed calls |
| Redis stopped in the middle of an order | Reading, placing, paying and status changes answer in under 20 ms; the waiting order is offered once Redis is back |
| Location pings, one instance, 5,000 riders | About 19,500 a second, p99 7 ms. The brief's load of 100 riders is 20 a second |

## The three questions

**How is double assignment prevented?** By the database, not by the worker being careful:

- A partial unique index allows one `PENDING` offer per order, and another allows one `ACCEPTED` offer.
- Accepting runs `UPDATE orders SET rider_id = … WHERE rider_id IS NULL AND status = 'READY'` with the order row locked.
- A rider's slot is reserved when the offer is made (`load = load + 1 WHERE load < capacity`), backed by a `CHECK`
  constraint. A rider can therefore always honour an offer, and can never be over capacity.
- Locks are always taken in the order *order, offer, rider*, and no transaction holds two riders, so dispatches cannot deadlock.

**What happens when a rider accepts after the timeout?** They get `409 OFFER_EXPIRED`. Accept and expiry lock the same
rows, so exactly one wins. The deadline is checked with the database clock inside the transaction, so a late accept
fails even if the timer job has not run yet.

**How do location writes scale?** A ping overwrites one GEO entry and one timestamp in a single Redis round trip and
never writes to Postgres, so storage depends on the number of riders and not on the number of pings. 5,000 riders
pinging every 5 seconds is 1,000 pings a second, about a twentieth of what one instance took in our benchmark. Whether a rider is online is checked at query time from that
timestamp, so it does not depend on a cleanup job.

## API notes

Interactive docs are at `/docs`. All errors look like
`{"error": {"code", "message", "details"?, "request_id"}}`.

**Status changes** (`POST /api/orders/:id/status`, body `{"status": "READY"}`)

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | restaurant, only after payment |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP | the assigned rider |
| PICKED_UP | DELIVERED | the assigned rider |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant |
| READY | CANCELLED | restaurant |

Admins may do any of these. Everything else returns `409 ILLEGAL_TRANSITION`, including repeating the current status.
Cancelling a paid order sets `payment_status` to `REFUND_PENDING`.

**Tracking** (`GET /api/orders/:id/track`, Server-Sent Events, token in the `Authorization` header, or as
`?access_token=` for the browser's `EventSource`, which cannot send headers). Every `data:` line
is a complete picture, so a missed message does no harm:

```json
{"type": "location", "order_id": "ord_…", "status": "PICKED_UP", "rider": {"id": "rid_…", "lat": 12.97, "lng": 77.59},
 "eta": {"seconds": 333, "minutes": 6, "arrives_at": "…"}, "eta_minutes": 6, "at": "…"}
```

The first message has type `snapshot`. The stream ends after DELIVERED or CANCELLED.

## What we chose where the brief was open

| Question | Our choice |
|---|---|
| Body of `POST /api/orders` | `{"restaurant_id", "items": [{"name", "quantity", "price"}], "delivery": {"lat", "lng", "address"}}`. Common spellings such as `restaurantId`, `qty`, `latitude` also work |
| `delivery` left out | The customer's saved home address is used. Test customers have one |
| Who sets prices | The menu price always wins. Only restaurants from `/api/eval/actors` accept items that are not on a menu: at the price sent, or 100 if there is none |
| Body of a location ping | `{"lat", "lng"}` |
| After payment | The order stays PLACED with `payment_status: PAID`, and the restaurant then accepts it |
| Repeated webhook event | `200` with `"outcome": "duplicate"` and no effect, so the provider stops retrying. Bad or older than 5 minutes signatures get `401` |
| Same idempotency key again | `200` with the original order. With a different body: `422` |
| Other client habits | A JSON header with an empty body, `null` for a missing field, item names as plain strings, status in any case |
| Do test riders start online? | Yes, near `near`, until they have been silent for 60 seconds |
| A rider misses pings but is not offline yet | After 20 seconds of silence they are asked only if no rider with a fresh position can take the order |
| A rider accepts and then vanishes | After about 5 minutes without a ping (`RIDER_LOST_SECONDS` after going offline) an order they have not picked up goes to another rider, but only if one nearby is free |
| Nobody accepts | Riders who have not been asked come first, then the order goes round again |

## Dispatch extras

- **Batching:** a rider already heading to the same restaurant gets a head start for a second order whose drop is
  within 2 km of the first. The ETA of the second customer includes the first stop.
- **Surge:** when at least 3 orders wait nearby and outnumber the free rider slots, the search radius grows from 5 to 8 km. Oldest orders go first.
- **Rate limiting:** per signed-in actor and not per address, with tighter limits on login and support.
- **Why this rider?** `GET /api/orders/:id/dispatch` shows every decision with the candidates, their distance and why they were skipped.
- **Fair retries:** orders waiting for a rider are retried every second, and a pile of old ones cannot starve new ones.
- **Live check:** `GET /api/ops/invariants` recounts double assignments and overloaded riders from raw rows.

## AI support

`POST /api/support/ask` with `{"question", "order_id"?}`. The model may only use three read-only tools (status, delay
analysis, timeline). The server fixes the order id, so a question cannot reach somebody else's order. It also sends the
first two results along with the question, so most answers need one model call, which matters on a free quota.

The delay reason is calculated from timestamps, not guessed by the model: each step is compared with its allowance
and the one that lost the most time is the cause. Ops see the same classification at `GET /api/ops/delays`.

Every model answer is checked before it is sent. If it claims a status other than the real one, contains a number
that no tool returned, or promises a refund date, it is dropped and a template with the same facts is used. The same
happens without an API key, on an outage or when the free quota is used up; `source` in the response says which one
answered.

Any OpenAI-compatible API works through `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY`.

## Deployment

The live service runs on Railway in Singapore, with Railway's Postgres and Redis, from the `Dockerfile` and
`railway.json` in this repo. To run your own, set:

`DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (long and random), `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`,
`EVAL_HOOKS=true`, and optionally `LLM_API_KEY`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`.

All settings are in [src/config.ts](src/config.ts).

## Known limits

- A rider who goes silent after picking the food up keeps the order, because only they can deliver it.
- While Redis is down, orders and payments work, but new offers and live tracking wait until it is back.
- ETA uses straight-line distance with a road factor of 1.35 and an average speed, not real traffic. On 300 random trips
  over the streets of the demo area, the way by road was 1.32 times the straight line (median).
- Refunds are marked as pending but not sent anywhere, because the payment provider is a mock.

Map and road data (`src/roads.json`, made by `scripts/build-roads.ts`) © OpenStreetMap contributors,
[ODbL](https://www.openstreetmap.org/copyright).

[DECISIONS.md](DECISIONS.md) records the choices, what broke and where AI helped.

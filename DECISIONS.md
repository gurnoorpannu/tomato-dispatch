# Decisions

## Choices

**Postgres for ownership, Redis for speed.** A Redis lock could also stop double assignment, but it can expire while its
holder is still working. A unique index cannot. Redis therefore only holds data that can be lost.

**Reserve the slot when offering, not when accepting.** Otherwise a rider with one free slot could be shown three offers
and be refused twice. The cost is that an ignored offer blocks a slot for up to 30 seconds.

**A sweeper next to the queue.** Saving an order as READY and adding a job are two systems, and a crash can come between
them. Every second the sweeper looks in Postgres for READY orders without a rider or a live offer, and for overdue
offers. The queue makes dispatch fast, the sweeper makes it certain.

**SSE instead of WebSocket.** Tracking only goes one way, SSE is plain HTTP and works with curl.

**Rider assignment is not a status.** The brief lists no ASSIGNED status, so the order stays READY with a `rider_id`.

**A template behind the model.** Free model quotas are small (Groq lists 100 requests a day for the default model), and
the live link must work for weeks. Support has to be correct without the model; the model makes it read better.

**A vanished rider loses the order only if someone else can take it.** The silence is noted in Postgres and not derived
from Redis alone. Otherwise emptying Redis would make every rider look lost and take away orders that are going fine.

## What broke

- **The real model did what the scripted one in the tests never did.** It read the delivery time as cooking time ("ready
  in 27 minutes"), and told to ignore its rules it answered "Your order was delivered" for food still in the kitchen.
  The check caught the second but not the first; it now catches both. Each question also took two or three calls, so the
  free limit of 10 a minute was gone after four questions. The facts are now sent with the question: one call, 0.6 s.
- **Riders who had left hid the ones who were online.** Dispatch asked Redis for the 200 nearest riders and then dropped
  the offline ones. After a few test runs in the same place, all 200 could be offline and an order found nobody. Found
  by reading the code; the search now widens until it has enough online riders.
- **"Redis is disposable" was only half true.** Emptying Redis was tested, stopping it was not. With Redis stopped, almost
  every request hung, even reading an order. The client libraries queue commands while disconnected; they now fail at
  once, and orders fall back to Postgres. `scripts/outage-test.ts` covers it.
- **One of 300 orders was not delivered in the first load run.** The offer history showed two simulated riders in a row
  ignoring it for 30 seconds each, and a third offer open when the run ended. Dispatch was right and the simulator gave
  up too early. It now ignores each order at most once.
- **An offer went to a rider who had already left.** Running the demo twice in a minute gave the second order to the
  first run's rider, who counts as online for 60 seconds. Riders silent for 20 seconds now rank behind live ones.
- **Old orders could starve new ones.** The sweeper retried the 200 oldest waiting orders, so 200 abandoned ones would have
  blocked every later order that needed a retry. Fresh orders now have their own share, and a test covers it.
- **A killed worker could hold up an order for 30 seconds or more.** The crash test passed on a laptop and failed in CI:
  119 of 120 delivered. The process had died in the middle of a dispatch job, the queue still counted that job as
  running, and every new job for the order had the same id and was dropped. Job ids now change every 2 seconds, which is
  safe because Postgres, not the queue, prevents double offers. A test freezes a job the same way.
- **Accepting an offer failed for some clients.** A POST with a JSON content type and no body got `400` from the web
  framework, before our code ran. Found by calling the API the way different HTTP clients do; now in the tests.
- **A deploy froze the live map.** The demo held a 2-minute lock that outlived the process. The lock is now 8 seconds
  long and renewed while the demo runs.
- **Raw webhook bodies and field aliases.** The hook that accepts spellings like `restaurantId` also ran for the
  webhook, where it would have turned the raw bytes into an object and broken every signature. It now skips buffers.

## Where AI helped, and where it is not used

- Written with Claude Code: design discussion, code, tests and documentation.
- Checked by running: integration tests on real databases, the load simulator, and the crash test.
- Not used at runtime for dispatch, ETA or delay reasons. Those must be exact and explainable, so they are plain code.

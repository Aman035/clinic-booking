# Infrastructure design: the 18-month target

This is how the system in this repo would run at the scale it has to reach in 18 months. The code
is already shaped for it (stateless API, Postgres as the source of truth, Redis for fan-out,
a queue for messages). This doc covers the parts a weekend build does not deploy.

## 1. Load we are designing for

| | Today | 18 months | Notes |
|---|---|---|---|
| Clinics | 400 | 1,500 | |
| Doctors | 1,200 | ~4,500 | assuming the same 3 per clinic |
| Appointments / day | 18,000 | 70,000 | |
| Booking peak | 200 / min | 1,000 / min | 9 to 11 a.m. |
| Receptionist screens | 400 | 1,500 | open all day |
| Messages / day | 18,000 | ≤ 140,000 | max 2 per appointment |

Peak math:

- **Writes.** 1,000 bookings/min is about **17/s** on average inside the burst. Bursts are spiky
  (people pile in at 9:00 sharp), so plan for **5x inside a minute: ~85 bookings/s**. Each booking is
  one transaction of about six small statements, held for a few milliseconds. A single modest
  Postgres primary handles this with a lot of headroom; this is not a write-scaling problem.
- **Reads.** Each booking is preceded by browsing: clinic list, doctors, a few slot lists. Call it
  10 reads per booking, so **~170 reads/s** at peak, almost all of them "free slots for doctor X on
  day Y". Those are cacheable for a few seconds because the booking re-checks capacity atomically.
- **Contention.** The real risk is not volume but many people hitting the *same* slot (a popular
  doctor's freed slot). That is a single-row problem, handled below.
- **Live screens.** 1,500 SSE connections, mostly idle. Events: about 3 per appointment
  (booked, confirmed, checked in) so ~210k/day, peaking at maybe 50/s. Small.
- **Messages.** ≤ 140k/day. Reminders cluster (24h-before reminders for morning slots go out in the
  morning), so peak send rate is perhaps 30 to 50/s. Small.

## 2. Architecture

```mermaid
flowchart LR
  subgraph Clients
    P[Patient phone<br/>13 KB JS, static]
    R[Receptionist screen<br/>SSE]
  end

  CDN[CDN / static hosting<br/>web app]
  LB[Load balancer]

  subgraph API["API (stateless, 3+ instances, autoscaled)"]
    A1[api-1]
    A2[api-2]
    A3[api-3]
  end

  PGB[PgBouncer]
  PG[(Postgres primary<br/>Multi-AZ)]
  RR[(Read replica)]
  RD[(Redis<br/>pub/sub + slot cache)]
  Q[[Message queue]]
  W[Message workers]
  WA[WhatsApp BSP]
  SMS[SMS provider<br/>DLT]

  P --> CDN
  P -->|book, confirm, cancel| LB
  R -->|board, actions, SSE| LB
  LB --> A1 & A2 & A3
  A1 & A2 & A3 --> PGB --> PG
  A1 & A2 & A3 -.reads.-> RR
  A1 & A2 & A3 <-->|publish / subscribe| RD
  PG -->|outbox| Q --> W
  W --> WA
  W -.fallback.-> SMS
```

Region: one region in India (e.g. Mumbai), Multi-AZ. All users are in India and health data
stays in the country. There is no need for multi-region active-active at this size.

### What each piece does

- **Static web app on a CDN.** The patient pages are ~13 KB of gzipped JS plus 3 KB of CSS, no web
  fonts. The first load on 3G is dominated by one API call, not by assets.
- **API.** Node/Fastify, stateless. Any instance can serve any request, including SSE. 3 instances
  of 1 to 2 vCPU are plenty for the peak; autoscale on p95 latency and CPU.
- **Postgres** is the source of truth for slots, appointments, links and the message schedule.
  The double-booking guarantee lives here (section 3).
- **PgBouncer** in transaction mode, because N instances x pool size will otherwise eat Postgres
  connections during autoscaling.
- **Read replica** for the receptionist board, slot lists and reporting. The booking write path
  always goes to the primary.
- **Redis** for two things only: pub/sub fan-out of clinic events to every API instance, and a
  short-lived cache of slot lists. Losing Redis degrades live updates; it never loses data.
- **Slot generator.** Slots are materialised from each doctor's weekly hours 14 days ahead, by an
  hourly job that takes a Postgres advisory lock so only one instance runs it. At 4,500 doctors that
  is ~125k slot rows a day, inserted with `ON CONFLICT DO NOTHING`; well within one batch per
  doctor. Leave closes slots (they are never deleted, because cancelled appointments reference
  them).
- **Message queue and workers.** In this build the queue *is* a Postgres table claimed with
  `FOR UPDATE SKIP LOCKED`. That is the right call up to and well past 140k/day: one less system,
  and scheduling a message is part of the booking transaction. At 10x I would move dispatch to
  SQS (or BullMQ on Redis) fed by the outbox, keeping Postgres as the schedule.

## 3. Never double-book

```mermaid
sequenceDiagram
  autonumber
  participant A as Patient A
  participant B as Patient B (and 198 others)
  participant API
  participant PG as Postgres

  A->>API: POST /bookings (slot 42)
  B->>API: POST /bookings (slot 42)
  API->>PG: BEGIN; UPDATE slots SET booked_count+1<br/>WHERE id=42 AND booked_count < capacity
  Note over PG: A's update takes the row lock
  API->>PG: (B) same UPDATE, waits on the lock
  PG-->>API: A: 1 row updated
  API->>PG: A: insert appointment, link, messages; COMMIT
  Note over PG: lock released, B re-checks WHERE<br/>against the committed row
  PG-->>API: B: 0 rows updated
  API-->>A: 201 booked
  API-->>B: 409 SLOT_FULL
```

- The rule is one conditional `UPDATE`. Row locking serialises writers on the same slot, and the
  `WHERE booked_count < capacity` is re-evaluated after each one commits.
- A `CHECK (booked_count <= capacity)` constraint makes overbooking impossible at the schema level
  even if some future code path forgets the `WHERE`.
- **Overbooking** is the same mechanism with `capacity > 1`, set per slot through
  `PUT /reception/slots/:id/capacity`, which cannot go below the seats already taken.
- **Retries** carry an `Idempotency-Key` (unique column). A retried request returns the original
  booking and link instead of a second booking, including when the retry races the original.
- **Hot slots at 10x.** Writers on one row queue for a few ms each, so even 1,000 people on one
  slot resolve in well under a second. If that ever became a problem, put a Redis `DECR` seat
  counter in front to reject the obvious losers before they reach Postgres. Postgres stays the
  judge; Redis only sheds load.

Why not the alternatives:

| Option | Why not |
|---|---|
| Check then insert in app code | Race between check and insert. The classic bug. |
| `SELECT ... FOR UPDATE` then count | Correct, but two round trips while holding the lock. |
| One row per seat with a unique `(slot_id, seat_no)` | Also correct. Needs seat rows pre-created or a retry loop to find a free seat number; the counter is simpler. |
| Redis lock / Redlock | Puts correctness in a cache with weaker durability guarantees. |
| `SERIALIZABLE` isolation | Correct, but losers get serialization failures and must retry; more load under contention, not less. |

## 4. Data model

```mermaid
erDiagram
  clinics ||--o{ doctors : employs
  doctors ||--o{ slots : has
  slots ||--o{ appointments : "holds up to capacity"
  patients ||--o{ appointments : books
  appointments ||--|| appointment_links : "has one"
  appointments ||--o{ messages : schedules

  slots {
    uuid id
    uuid doctor_id
    timestamptz starts_at
    smallint capacity
    smallint booked_count "CHECK <= capacity"
  }
  appointments {
    uuid id
    uuid slot_id
    enum status
    text source "online | phone"
    text visit_reason "staff only"
    text idempotency_key "UNIQUE"
  }
  appointment_links {
    uuid id
    bytea token_hash "sha256, UNIQUE"
    timestamptz expires_at
  }
  messages {
    bigint id
    text kind "confirmation | reminder"
    text channel "whatsapp | sms"
    timestamptz send_at
    text status
  }
```

Sizing (rough, from row widths plus indexes):

- **Appointments** with their link and messages: about 1 KB per appointment all in, so
  70k/day is ~70 MB/day, **~25 GB/year**.
- **Slots:** ~4,500 doctors x ~28 slots/day is ~125k rows/day, ~45M rows/year, ~5 to 10 GB/year.
- **Patients:** 25 lakh today, maybe 1 crore later: ~2 GB.

A primary with 4 vCPU / 16 GB RAM and 200 GB storage covers year one with room to spare. Partition
`slots` and `appointments` by month once they pass ~100M rows, and archive months older than the
retention period to cold storage.

## 5. Live receptionist screens

```mermaid
flowchart LR
  B[Booking on api-2] -->|after commit| PUB[Redis PUBLISH clinic:id]
  PUB --> S1[api-1 subscriber]
  PUB --> S2[api-2 subscriber]
  PUB --> S3[api-3 subscriber]
  S1 -->|SSE| R1[Screens of that clinic on api-1]
  S3 -->|SSE| R3[Screens of that clinic on api-3]
```

- SSE instead of WebSockets: the data flows one way (server to screen), it goes through every proxy
  and CDN, and the browser reconnects on its own.
- On every (re)connect, the screen reloads the board and then applies events. It also does a
  full refresh every 60 s. So a missed event costs at most a minute of staleness, never wrong data.
- 1,500 idle sockets over 3 instances is trivial for Node. Heartbeats every 25 s stop load
  balancers from closing them; set the LB idle timeout above that.
- **At 10x:** each instance currently receives every clinic's events. Switch to subscribing only
  to `clinic:<id>` channels that have a local connection.
- **Guaranteed delivery:** events are published after commit, best effort. The upgrade is a
  transactional outbox: write the event row in the same transaction, and a relay publishes it.
  The periodic resync makes this a nice-to-have at this size, not a must.

## 6. Messaging and the ₹1 budget

Each appointment gets at most two utility messages: a confirmation with the confirm/cancel link
right away, and one reminder (24h before, or 2h before for same-day bookings). WhatsApp utility
template first, SMS as fallback if the number is not on WhatsApp or delivery fails.

Prices (checked 27 Nov 2026):

- **WhatsApp.** Meta charges per delivered message by category and country, effective 1 July 2025,
  and utility templates sent inside an open customer service window stopped being free on
  1 Oct 2026 ([Meta pricing docs](https://developers.facebook.com/docs/whatsapp/pricing)). Meta
  publishes the INR rate card as a linked CSV which I could not read directly. Several independent
  write-ups of that card put the India **utility rate at ₹0.115** and marketing at ₹0.863, with
  Business Solution Providers charging roughly **₹0.145 to ₹0.16** per utility message, plus
  18% GST ([1](https://dev.to/xreach51/whatsapp-business-api-pricing-in-india-2026-every-layer-of-the-bill-12i7),
  [2](https://www.messagify.in/blog/whatsapp-api-pricing-india),
  [3](https://amomic.in/blog/whatsapp-business-api-pricing-india)). Confirm against Meta's CSV
  before committing a budget.
- **SMS.** DLT-registered transactional SMS is commonly quoted at **₹0.12 to ₹0.30** per segment
  at volume, before GST. Fast2SMS publishes ₹0.25 at its entry slab, and MSG91 is quoted from
  ₹0.25 down to ₹0.16 ([Fast2SMS](https://fast2sms.com/pricing),
  [MessageCentral](https://www.messagecentral.com/en-in/blog/a2p-sms-pricing-india)).
  Enterprise rates are negotiated and usually lower.

Worst cases per appointment, with GST:

| Scenario | Cost |
|---|---|
| 2 WhatsApp utility at BSP ₹0.16 | 2 x 0.16 x 1.18 = **₹0.38** |
| 2 SMS at ₹0.25 | 2 x 0.25 x 1.18 = **₹0.59** |
| 1 WhatsApp fails, retried as SMS, plus reminder by SMS | (0.16 + 0.25 + 0.25) x 1.18 = **₹0.78** |

All under ₹1, with room for one more reminder if no-show data shows it pays for itself. The cost
of each sent message (before GST) is stored on the row (`messages.cost_paise`), so cost per appointment is a
query, not a guess. The rules that keep it under budget:

- Never more than two scheduled messages per appointment (unit tested), plus one cancellation
  notice when the clinic cancels: 3 x 0.16 x 1.18 = ₹0.57.
- Pending and in-flight messages are skipped the moment an appointment is cancelled, and the
  worker never sends for an appointment that is no longer live.
- No marketing-category templates. The copy is strictly transactional, which keeps it in the
  utility category.

## 7. The 2-second booking screen at peak

- Static assets from a CDN, 13 KB JS gzipped (Preact runtime in production, React in dev).
- The slot list is one indexed query (`slots (doctor_id, starts_at)`), sent with
  `Cache-Control: max-age=5`, and can be served from Redis or the CDN edge at peak.
- Nothing on the booking path waits for messaging or fan-out; those happen after commit.
- Network failures are retried safely (idempotency keys), with a 10 s timeout so a dead
  connection fails visibly instead of spinning.

## 8. What breaks first at 10x (10,000 bookings/min)

In the order I expect to hit them:

1. **Database connections.** More API instances times pool size. Fix: PgBouncer (already in the
   plan), smaller per-instance pools.
2. **Slot-list reads** on the primary. Fix: serve from the replica plus a Redis cache invalidated by
   the `slot.updated` event we already publish.
3. **Message dispatch from Postgres.** 1.4M/day with bursts. Fix: outbox to SQS or BullMQ,
   horizontally scaled workers, provider rate limits respected per sender.
4. **Event fan-out to every instance.** Fix: per-clinic channel subscriptions.
5. **Table growth.** Fix: monthly partitions, archiving.

The hot-slot guarantee does not change at 10x. It is per row, so it scales with the number of
slots, not with total traffic.

## 9. Monitoring

The one alert that matters most: **failed bookings**, meaning `POST /bookings` responses that are
5xx or time out (not `SLOT_FULL`, which is the system working), above 1% over 5 minutes during
clinic hours. Close behind:

| Signal | Why |
|---|---|
| Confirm/cancel link failures (5xx, not 404/410) | Patients who cannot cancel become no-shows |
| Oldest pending message age | Reminders that go out late do nothing |
| Message failure rate by channel | Provider outage or template rejection |
| p95 latency of `POST /bookings` and the slot list | The 2-second goal |
| Postgres lock wait time on `slots` | Early sign of hot-slot contention |
| Connected SSE screens per clinic | A clinic at zero during hours means their screen is down |

Product metrics come straight from the data: the board's day numbers (wait, no-shows,
cancellations by who, waitlist refills, message cost per appointment) are one query per clinic per
day. At scale the same query feeds a nightly rollup table for cross-clinic dashboards, run against
the read replica.

Logs are structured JSON. Link tokens are scrubbed from request logs. Phone numbers are masked in
messaging logs.

## 10. Security and privacy

- **Links** carry an opaque 22 character token: no appointment id, name or phone. The database
  stores only its SHA-256, so a database leak does not leak working links. Links expire a day after
  the appointment. The patient page shows clinic, doctor, time and status, and nothing else.
- **Visit reason** is visible to clinic staff only. It is never in a link, a message, or a
  patient-facing API response (covered by tests).
- **Staff auth** (built): per-clinic staff accounts with scrypt password hashes, opaque 12 hour
  sessions stored as hashes, every reception query scoped to the session's clinic, and an audit
  log written in the same transaction as each change. At scale: SSO for clinic chains, roles
  (receptionist, doctor, clinic admin), and audit log retention rules.
- **Rate limiting** (built): generous per-IP limits backed by Redis so they hold across instances
  (generous because of carrier-grade NAT on Indian mobile networks), plus a hard cap of 3 upcoming
  online bookings per phone number. Next: OTP on the phone number for online booking, which also
  proves the patient owns the number the link goes to.
- Encryption at rest and in transit, backups with point-in-time recovery, and retention rules in
  line with the DPDP Act.

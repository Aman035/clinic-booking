# System design: clinic appointment booking

Written the way I would answer it as a system design problem: requirements, estimations, API,
high-level design, then what is weak about it and what I would improve. The code in this repo
implements the design at small scale; this doc covers how it holds up at the 18-month target.

## Contents

1. [Problem](#1-problem)
2. [Requirements](#2-requirements)
3. [Estimations](#3-estimations)
4. [API design](#4-api-design)
5. [High-level design](#5-high-level-design)
6. [Deep dives](#6-deep-dives)
7. [Drawbacks](#7-drawbacks)
8. [What we can improve](#8-what-we-can-improve)
9. [Monitoring](#9-monitoring)
10. [Security and privacy](#10-security-and-privacy)

---

## 1. Problem

A chain of clinics takes appointments online and over the phone. Too many patients do not turn up,
waits are long, the clinic itself cancels too often, and the booking screen is slow at the morning
rush. We need a booking system where:

- patients book, confirm and cancel from a cheap phone on patchy data, without installing an app
  or logging in, and phone bookings get exactly the same experience;
- the receptionist's screen stays the single source of truth and updates live;
- a slot is never double-booked unless the doctor chose to overbook it, even when hundreds of
  people go for the same freed slot at once;
- links and messages reveal the minimum (health data), and messaging costs under ₹1 per
  appointment.

It has to work at today's scale (400 clinics) and at 1,500 clinics in 18 months.

## 2. Requirements

### 2.1 Functional

**Core (asked for):**

| # | Requirement |
|---|---|
| F1 | Patients see a doctor's free slots for a day and book one with name and mobile number |
| F2 | Receptionists book on behalf of patients who phone in |
| F3 | Every patient gets a link (WhatsApp, SMS fallback) to confirm or cancel, with no app and no login |
| F4 | Patients get a reminder before the appointment |
| F5 | Receptionists see the clinic's day live: bookings, confirmations, cancellations, as they happen |
| F6 | Receptionists check patients in, mark no-shows and cancel |
| F7 | A doctor can choose to overbook a slot (more than one patient per slot) |
| F8 | A cancelled seat becomes bookable again immediately |

**Supporting (needed to run it for real, built here):**

| # | Requirement |
|---|---|
| F9 | Staff sign in; each receptionist only sees and changes their own clinic; changes are audited |
| F10 | Slots come from each doctor's weekly hours; leave closes slots before patients book them |
| F11 | A full day has a waitlist; a freed seat is offered to the people waiting |
| F12 | The receptionist can mark a doctor as running late; patients see it on their link |
| F13 | The day's goal metrics (wait, no-shows, cancellations, message cost) are visible on the board |

**Out of scope:** payments, rescheduling as one action, real messaging providers (mocked behind an
interface), OTP verification of phone numbers, multiple languages.

### 2.2 Non-functional

| Property | Target | Why |
|---|---|---|
| **Correctness of seats** | Strong consistency. Never more bookings than capacity, under any concurrency | The core promise. Wrong here means two patients for one slot |
| **Latency** | Booking screen usable in under 2 s on 3G at the morning peak; API p95 under 300 ms | A product goal in the brief |
| **Freshness of the board** | Changes visible in about a second; never more than a minute stale | The board is the source of truth for staff |
| **Availability** | 99.9% during clinic hours (about 45 minutes of downtime a month) | Front desks cannot work without it |
| **Durability** | No committed booking is ever lost | Patients turn up for bookings we confirmed |
| **Retry safety** | Any request can be retried on a bad network without creating duplicates | Patchy mobile data is the normal case |
| **Client weight** | Patient pages under ~20 KB of JS, no fonts, no app | ₹8,000 phones on patchy data |
| **Privacy** | Links and messages show clinic, doctor, time and actions only. No reason for visit, ever. Data stays in India | Health data; DPDP Act |
| **Cost** | Messaging under ₹1 per appointment | In the brief |
| **Scalability** | 1,500 clinics, 70k appointments a day, 1,000 bookings a minute, 1,500 live screens, without a redesign | The 18-month target |

## 3. Estimations

### 3.1 Inputs

| | Today | 18 months | Notes |
|---|---|---|---|
| Clinics | 400 | 1,500 | |
| Doctors | 1,200 | ~4,500 | same 3 per clinic |
| Registered patients | 25 lakh | ~1 crore | assumed to grow with clinics (x3.75) |
| Appointments / day | 18,000 | 70,000 | |
| Booking peak | 200 / min | 1,000 / min | 9 to 11 a.m. |
| Receptionist screens | 400 | 1,500 | open all day |

### 3.2 Traffic

| Quantity | Calculation | Result |
|---|---|---|
| Average booking rate | 70,000 over a 12 h clinic day | **~1.6 / s** |
| Peak booking rate | 1,000 / min | **~17 / s** |
| Burst inside the peak | people pile in at 9:00 sharp: plan for 5x | **~85 / s** |
| Read : write ratio | browsing clinics, doctors, a few slot lists per booking | **~10 : 1** |
| Peak reads | 17 x 10, and 85 x 10 in a burst | **~170 / s, up to ~850 / s** |
| Link opens | ~2 per appointment (confirm, then check before leaving) | **~140k / day** |
| Messages | 2 per appointment, plus clinic-cancellation notices and waitlist offers | **~150k / day**, peaks of 30 to 50 / s when reminders cluster |
| Live screens | 1,500 SSE connections | ~60 heartbeats / s, ~3 events per appointment: **~210k events / day** |

Takeaways: writes are small (a single Postgres primary handles hundreds of these transactions a
second). Reads dominate and are cacheable for a few seconds. The real risk is not volume but
**contention**: many people hitting one row at once.

### 3.3 Storage

| Data | Calculation | Per year |
|---|---|---|
| Appointments, with link, messages and audit rows | ~1 KB x 70k / day | **~25 GB** |
| Slots | 4,500 doctors x ~28 slots / day = ~125k rows / day, ~60 B each plus index | **~5 to 10 GB** (~45M rows) |
| Patients | 1 crore x ~200 B | **~2 GB** total |

A primary with 4 vCPU, 16 GB RAM and 200 GB of storage covers year one with headroom.

### 3.4 Bandwidth and connections

- A slot list is ~28 slots x ~120 B = **~3.5 KB**. At 850 reads/s that is ~3 MB/s (~24 Mbps).
  Trivial, and most of it can be served from cache.
- Patient page assets: 13 KB JS + 3 KB CSS gzipped, served from a CDN, cached after first load.
- Database connections: 3 API instances x 20 = 60. Fine for one primary; PgBouncer once instances
  autoscale.

## 4. API design

### 4.1 Principles

- **REST over JSON**, resource-oriented, with one stream endpoint (SSE) for the live board.
- **Idempotency everywhere it matters.** `POST /bookings` takes an `Idempotency-Key`; a retry
  returns the original booking. Confirm and cancel are idempotent by design.
- **Typed errors.** `{"error": {"code": "SLOT_FULL", "message": "..."}}`. Clients switch on the code,
  never on message text.
- **Three kinds of caller, three credentials.** Patients: an opaque link token in the URL path
  (nothing identifying inside it). Staff: an opaque bearer session token, scoped to one clinic.
  SSE (which cannot send headers): a one-minute ticket bound to the clinic and the session.
- **Scoping from the credential, not the URL.** Staff endpoints carry no clinic id; the clinic comes
  from the session. Another clinic's resources answer `404`, the same as missing ones.

### 4.2 Core endpoints

| Method | Path | Caller | Purpose |
|---|---|---|---|
| GET | `/doctors/:id/slots?date=` | patient | free slots for a day; `Cache-Control: max-age=5` |
| POST | `/bookings` | patient | book a slot. `201`, `200` on replay, `409 SLOT_FULL` |
| GET | `/links/:token` | patient | the minimal appointment view |
| POST | `/links/:token/confirm` | patient | confirm (idempotent) |
| POST | `/links/:token/cancel` | patient | cancel and free the seat (idempotent) |
| POST | `/reception/bookings` | staff | phone booking |
| GET | `/reception/board?date=` | staff | the whole day in one request |
| GET | `/reception/stream?ticket=` | staff | SSE: live changes for the clinic |
| POST | `/reception/appointments/:id/:action` | staff | check in, call in, done, no-show, cancel |

The full list (waitlist, schedules, leave, auth, audit) is in the
[README](../README.md#reference).

### 4.3 Example: a booking and its retry

```http
POST /bookings
Idempotency-Key: 6c1f0a4e-...
Content-Type: application/json

{ "slotId": "05c1762a-...", "name": "Asha", "phone": "98123 45678" }

201 Created
{ "status": "booked", "startsAt": "2026-11-28T03:30:00Z",
  "manageUrl": "https://.../#/a/icOC5AB-DqKSTPWDHHlU9m", "replayed": false }
```

The same request again (response lost on a bad network) returns `200` with the same `manageUrl`
and `"replayed": true`. The same key with a different slot or phone returns
`422 IDEMPOTENCY_KEY_REUSED`.

## 5. High-level design

### 5.1 Architecture at the 18-month scale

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

One region in India (e.g. Mumbai), Multi-AZ. All users are in India and health data stays in the
country; there is no need for multi-region active-active at this size.

### 5.2 Components

| Component | Role | Built here? |
|---|---|---|
| **Static web app on a CDN** | Patient pages and the board. 13 KB of JS for patients; the board is a separate chunk | Yes (GitHub Pages ready) |
| **API** (Node, Fastify) | Stateless. Any instance serves any request, including SSE. Autoscale on p95 latency and CPU | Yes |
| **Postgres** | Source of truth for slots, appointments, links, the message schedule and the audit log. Holds the double-booking guarantee | Yes |
| **PgBouncer** | Transaction pooling so autoscaled instances do not exhaust connections | No, needed at scale |
| **Read replica** | Board, slot lists and reporting. The booking path always hits the primary | No, needed at scale |
| **Redis** | Pub/sub fan-out of clinic events to every API instance; shared rate-limit counters; slot-list cache at scale. Losing it degrades live updates, never data | Yes (cache not yet) |
| **Message queue and workers** | Today a Postgres table claimed with `FOR UPDATE SKIP LOCKED`, worker in every API instance. At scale: outbox to SQS or BullMQ | Postgres version |
| **Slot generator** | Hourly job materialising slots 14 days ahead from weekly hours; one instance at a time via an advisory lock | Yes |

### 5.3 Data model

```mermaid
erDiagram
  clinics ||--o{ doctors : employs
  clinics ||--o{ staff : employs
  doctors ||--o{ doctor_schedules : "weekly hours"
  doctors ||--o{ doctor_leave : "away on"
  doctors ||--o{ slots : has
  slots ||--o{ appointments : "holds up to capacity"
  patients ||--o{ appointments : books
  appointments ||--|| appointment_links : "has one"
  appointments ||--o{ messages : schedules
  doctors ||--o{ waitlist_entries : "waited for"
  waitlist_entries ||--o{ waitlist_offers : "offered"

  slots {
    uuid id
    uuid doctor_id
    timestamptz starts_at
    smallint capacity
    smallint booked_count "CHECK <= capacity"
    timestamptz closed_at "leave / schedule"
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
    text kind "confirmation | reminder | cancellation | waitlist_offer"
    text channel "whatsapp | sms"
    timestamptz send_at
    text status
    int cost_paise
  }
```

Why Postgres and not a NoSQL store: the core problem is a transactional invariant across rows
(seat count, appointment, link, messages in one commit). That is exactly what a relational
database with row locks and constraints is for, and the volume is far below what one primary
handles.

### 5.4 Key flows

**Booking.** Upsert the patient, then one conditional `UPDATE` claims a seat, then insert the
appointment, link and scheduled messages, then commit. After commit, publish to Redis so every
board updates. Details in [6.1](#61-never-double-book).

**Confirm or cancel by link.** The link holds an opaque token. The API looks up its SHA-256,
checks expiry, and applies the action in one transaction. Cancel frees the seat, skips pending
messages, and offers the seat to the waitlist.

**Phone booking.** The same booking function with `source = 'phone'` and a staff-only visit reason.
The patient gets the same link, so from then on both kinds of booking behave identically.

**Live board.** Load the day in one request, then apply SSE events. Reload on every reconnect and
every 60 seconds, so a missed event costs at most a minute of staleness, never wrong data.

**Reminders.** Scheduled in the booking transaction: a confirmation now, one reminder 24 h before
(or 2 h before for same-day bookings). Workers claim due rows with `SKIP LOCKED`, send WhatsApp
first and fall back to SMS with backoff, and never send for an appointment that is no longer live.

**Waitlist.** When a seat frees up, the first three people waiting get an offer link. Claims go
through the normal booking path, so exactly one wins. Offers are not holds (see
[section 7](#7-drawbacks) for the trade-off).

## 6. Deep dives

### 6.1 Never double-book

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
- A `CHECK (booked_count <= capacity)` constraint makes overbooking impossible at the schema level,
  even if some future code path forgets the `WHERE`.
- **Overbooking** is the same mechanism with `capacity > 1`.
- **Retries** carry an `Idempotency-Key` (unique column plus a request fingerprint), including when
  the retry races the original.
- **Proof:** the load demo fires 200 concurrent requests at one freed slot over real HTTP and gets
  exactly 1 success and 199 `SLOT_FULL`. Integration tests do the same at the service level, and for
  overbooked slots, freed seats and racing idempotency keys.

Alternatives considered:

| Option | Why not |
|---|---|
| Check then insert in app code | Race between check and insert. The classic bug |
| `SELECT ... FOR UPDATE` then count | Correct, but two round trips while holding the lock |
| One row per seat, unique `(slot_id, seat_no)` | Also correct. Needs seat rows pre-created or a retry loop to find a free seat; the counter is simpler |
| Redis lock / Redlock | Puts correctness in a cache with weaker durability guarantees |
| `SERIALIZABLE` isolation | Correct, but losers get serialization failures and must retry: more load under contention, not less |

### 6.2 Messaging and the ₹1 budget

Each appointment gets at most two utility messages: a confirmation with the confirm/cancel link
right away, and one reminder. A clinic cancellation adds a notice. WhatsApp utility template first,
SMS as fallback.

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
- **SMS.** DLT-registered transactional SMS is commonly quoted at **₹0.12 to ₹0.30** per segment at
  volume, before GST. Fast2SMS publishes ₹0.25 at its entry slab, and MSG91 is quoted from ₹0.25
  down to ₹0.16 ([Fast2SMS](https://fast2sms.com/pricing),
  [MessageCentral](https://www.messagecentral.com/en-in/blog/a2p-sms-pricing-india)).
  Enterprise rates are negotiated and usually lower.

Per appointment, with GST:

| Scenario | Cost |
|---|---|
| 2 WhatsApp utility at BSP ₹0.16 | 2 x 0.16 x 1.18 = **₹0.38** |
| Plus a clinic-cancellation notice | 3 x 0.16 x 1.18 = **₹0.57** |
| 2 SMS at ₹0.25 | 2 x 0.25 x 1.18 = **₹0.59** |
| WhatsApp fails, retried as SMS, reminder by SMS | (0.16 + 0.25 + 0.25) x 1.18 = **₹0.78** |

All under ₹1. What keeps it there: never more than two scheduled messages per appointment (unit
tested); pending and in-flight messages are skipped the moment an appointment is cancelled; no
marketing-category templates. The cost of each sent message is stored on its row, so cost per
appointment is a query (shown on the board), not a guess.

### 6.3 The 2-second booking screen at peak

- Static assets from a CDN: 13 KB of JS gzipped (Preact runtime in production), no web fonts.
- The slot list is one indexed query (`slots (doctor_id, starts_at)`) sent with
  `Cache-Control: max-age=5`; at scale it is served from Redis or the CDN edge. Staleness is safe
  because the booking re-checks capacity atomically.
- Nothing on the booking path waits for messaging or fan-out; those run after commit.
- A 10 s client timeout plus safe retries, so a dead connection fails visibly instead of spinning.

### 6.4 Live receptionist screens

```mermaid
flowchart LR
  B[Booking on api-2] -->|after commit| PUB[Redis PUBLISH clinic:id]
  PUB --> S1[api-1 subscriber]
  PUB --> S2[api-2 subscriber]
  PUB --> S3[api-3 subscriber]
  S1 -->|SSE| R1[Screens of that clinic on api-1]
  S3 -->|SSE| R3[Screens of that clinic on api-3]
```

- SSE, not WebSockets: data flows one way, it passes through every proxy and CDN, and browsers
  reconnect on their own.
- 1,500 mostly idle sockets over 3 instances is trivial for Node. Heartbeats every 25 s keep load
  balancers from closing them; set the LB idle timeout above that.
- Streams are bound to the staff session: signing out or expiry closes them within a minute.

## 7. Drawbacks

Honest weaknesses of the design as built, and what each costs:

| Drawback | Impact | Mitigation today |
|---|---|---|
| **Post-commit work is best effort** (events, waitlist offers run after the response, in memory) | A crash right after a cancellation loses that seat's waitlist offer; a dropped event is up to a minute late on the board | Graceful shutdown drains in-flight work; boards resync every 60 s |
| **Postgres doubles as the message queue** | Polling every 2 s; dispatch competes with booking traffic for the primary | Volume is small (~150k/day); `SKIP LOCKED` keeps workers from blocking each other |
| **No OTP on the patient's phone** | Anyone can book with someone else's number, including 3 bookings to lock them out of online booking | Per-number cap, rate limits; they can still book by phone |
| **Phone number is the patient identity** | A shared family phone maps to one patient record | Name kept per record; dependants are future work |
| **Every instance receives every clinic's events** | Fan-out cost grows with total events, not with screens per instance | Fine at ~210k events/day |
| **Hot slot = one row lock queue** | 1,000 people on one slot wait on each other, a few ms each | Resolves in well under a second; acceptable |
| **Waitlist offers are not holds** | A waiter can tap and find the seat gone | Deliberate: no held state, no timers, no empty seats while a message is ignored; three offers fill it faster |
| **Slot reads hit the primary** | Read load and booking writes share one database | Fine at today's scale; replica and cache at 18 months |
| **Single region** | A regional outage takes the system down | Multi-AZ within the region; the 99.9% target allows it |
| **Staff sessions in localStorage** | An XSS bug could read a token | The app renders no HTML from data; sessions expire in 12 h |
| **Generous per-IP rate limits** | One machine can send a lot before it is stopped | Deliberate (carrier-grade NAT); the real limits are per account and per patient |

## 8. What we can improve

### 8.1 What breaks first at 10x (10,000 bookings a minute)

In the order I expect to hit them:

1. **Database connections.** More instances x pool size. Fix: PgBouncer, smaller per-instance pools.
2. **Slot-list reads on the primary.** Fix: read replica, plus a Redis cache invalidated by the
   `slot.updated` event we already publish.
3. **Message dispatch from Postgres.** ~1.5M/day with bursts. Fix: transactional outbox to SQS or
   BullMQ, horizontally scaled workers, provider rate limits respected per sender.
4. **Event fan-out to every instance.** Fix: subscribe only to `clinic:<id>` channels that have a
   local connection.
5. **Table growth.** Fix: monthly partitions on `slots` and `appointments`, archive old months.

The double-booking guarantee does not change at 10x: it is per row, so it scales with the number
of slots, not with total traffic. If a single slot ever became extreme, a Redis `DECR` seat counter
in front can reject obvious losers before Postgres; Postgres stays the judge.

### 8.2 Product and platform improvements

| Improvement | Why |
|---|---|
| **Transactional outbox** for events and waitlist offers | Closes the best-effort gap in section 7 |
| **OTP on online booking** | Stops number squatting and proves the patient owns the number the link goes to |
| **Hindi and regional languages** in templates and UI | Reach, and fewer missed messages |
| **Offline-tolerant patient page** | Cache the last view so the appointment opens with no signal |
| **Roles and SSO** for clinic chains (receptionist, doctor, admin) | Real organisations, not seeded accounts |
| **Rescheduling as one action** | Today it is cancel plus book |
| **Smarter reminders** | Use no-show history to decide who gets a second reminder, still under ₹1 |
| **Nightly rollups** of the day numbers across clinics | Network-wide dashboards without querying live tables |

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
| Connected SSE screens per clinic | A clinic at zero during hours means its screen is down |

Product metrics come straight from the data: the board's day numbers (wait, no-shows,
cancellations by who, waitlist refills, message cost per appointment) are one query per clinic per
day. At scale the same query feeds a nightly rollup against the read replica.

Logs are structured JSON. Link tokens, offer tokens, stream tickets and phone numbers are scrubbed
from request logs.

## 10. Security and privacy

- **Links** carry an opaque 22 character token: no appointment id, name or phone. The database
  stores only its SHA-256, so a database leak does not leak working links. Links expire a day after
  the appointment. The patient page shows clinic, doctor, time and status, nothing else.
- **Visit reason** is visible to clinic staff only. It is never in a link, a message, or a
  patient-facing response (covered by tests).
- **Staff auth:** per-clinic accounts with scrypt password hashes, opaque 12 hour sessions stored as
  hashes, every reception query scoped to the session's clinic, and an audit log written in the same
  transaction as each change.
- **Rate limiting:** generous per-IP limits (carrier-grade NAT) with client IPs taken only from a
  configured number of trusted proxies, 10 failed sign-ins per account per 15 minutes, and at most 3
  upcoming online bookings per phone number.
- Encryption at rest and in transit, backups with point-in-time recovery, and retention rules in
  line with the DPDP Act.

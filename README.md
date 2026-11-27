# Clinic booking

Appointment booking for a network of clinics. Patients book online or over the phone, confirm
or cancel from a link without an app or a login, and the receptionist's screen updates live as
it happens.

It is built around one guarantee: **a slot is never double-booked unless the doctor chose to
overbook it**. Postgres enforces this, not application code, and a load demo shows it holding
under 200 simultaneous attempts.

```
$ make up && make demo

Slot:   Dr. Kavya Nair, Koramangala Health Centre, 28 Nov 2026, 9:15 am (capacity 1)
Setup:  booked by one patient, then cancelled. Slot is free again.

Firing 200 concurrent booking requests for that slot...

  1 succeeded, 199 rejected (SLOT_FULL)

  Server view: booked_count=1/1, live appointments on slot=1
  Latency (ms): p50=130 p95=175 max=178, wall=189

PASS: exactly one booking won the slot.
```

<sub>Real output from the Docker Compose stack on an Apple M2, 16 GB. Latency is for the whole burst
of 200, including queueing on one row lock. Your numbers will differ; the 1/199 split will not.</sub>

| Patient: book | Patient: the link from WhatsApp/SMS | Receptionist: live board |
|---|---|---|
| ![Booking](docs/images/patient-booking.jpg) | ![Patient link](docs/images/patient-link.jpg) | ![Reception board](docs/images/reception-board.jpg) |

---

## Contents

1. [Quick start](#quick-start)
2. [What it does](#what-it-does)
3. [Architecture](#architecture)
4. [How the key flows work](#how-the-key-flows-work)
5. [Design decisions and trade-offs](#design-decisions-and-trade-offs)
6. [Product directives, and how each is met](#product-directives-and-how-each-is-met)
7. [Goals: what moves each one, and what to watch](#goals-what-moves-each-one-and-what-to-watch)
8. [API](#api)
9. [Project layout](#project-layout)
10. [Testing](#testing)
11. [Configuration and deployment](#configuration-and-deployment)
12. [Out of scope](#out-of-scope)
13. [What I would do next](#what-i-would-do-next)
14. [Time](#time)

The infrastructure design for the 18-month target (1,500 clinics, 1,000 bookings/min) is in
**[docs/INFRA.md](docs/INFRA.md)**.

---

## Quick start

You need Docker and Node 20+.

```bash
make up      # Postgres, Redis, API and web app in Docker, seeded with demo clinics
make demo    # 200 concurrent bookings on one freed slot
make check   # install, typecheck, run all tests, build
make down
```

| | URL |
|---|---|
| Patient booking | http://localhost:8080 |
| Receptionist board | http://localhost:8080/#/reception |
| Mock phone inbox (what patients receive) | http://localhost:8080/#/inbox |
| API health | http://localhost:3000/healthz |

Receptionist demo logins, one per clinic: `reception@indiranagar.example`,
`reception@koramangala.example`, `reception@whitefield.example`, password `clinic-demo-123`
(set `SEED_STAFF_PASSWORD` to change it).

To see the live updates: sign in to the board as `reception@indiranagar.example` (Sunrise Family
Clinic), pick tomorrow, then book or cancel from the patient app in another window. The board
changes within a second.

For hot reload during development: `make dev` (API on :3000, web on :5173).

## What it does

**Patients** (no account, no app)
- Pick clinic, doctor, day and time on one screen, enter name and mobile, book.
- Get a WhatsApp message (SMS fallback) with a link. The link opens a page showing the clinic,
  doctor, time and two buttons: confirm or cancel. Nothing else, and never the reason for the visit.
- See "Dr. Rao is running about 20 minutes late" on that page when the receptionist sets it.
- Get one reminder: 24 hours before, or 2 hours before for same-day bookings.
- If a day is full, join the waitlist. When a seat frees up, the first three people waiting get a
  message with a link; the first to tap gets it.

**Receptionists**
- Sign in with their own account. They only ever see and change their own clinic, and every change
  they make is in an audit log with their name on it.
- One board per clinic per day: doctors as columns, time slots as rows, every appointment with its
  status, source (online or phone) and visit reason.
- Book patients who phone in. The patient gets the same link by message as an online booking.
- Check in, call in, mark done, mark no-show, cancel. If the clinic cancels, the patient gets a message
  saying so. Set a doctor's delay.
- Everything patients do (book, confirm, cancel) appears on the board live.

**Doctors' hours and leave** (set from the board by the receptionist)
- Weekly hours per doctor (day, from, to, slot length, seats per slot). Slots are generated from
  them 14 days ahead, hourly, by whichever API instance gets the lock. Changing hours closes empty
  slots the new hours drop and never touches slots that have patients.
- Leave closes the doctor's slots on those days before anyone can book them, and lists the
  patients already booked so the receptionist can call them or cancel (which messages them).
- Overbooking is the doctor's choice per block of hours, or per slot from the board (seats control,
  which refuses to go below seats already taken). Seats set by hand on one slot win over the weekly
  hours. Overlapping hours on the same day are rejected. The seed has Dr. Arjun Shetty taking two patients
  per morning slot.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    P["Patient pages<br/>13 KB JS gzipped"]
    R["Receptionist board<br/>lazy-loaded chunk"]
  end

  subgraph API["API: Node + Fastify (stateless, run N copies)"]
    direction TB
    CAT[catalog<br/>clinics, doctors, slots]
    BK[booking<br/>atomic seat claim]
    LNK[links<br/>confirm / cancel by token]
    REC[reception<br/>board, actions, SSE hub]
    MSG[messaging worker<br/>SKIP LOCKED queue]
  end

  PG[("Postgres<br/>source of truth")]
  RD[("Redis<br/>pub/sub")]
  PROV["WhatsApp / SMS<br/>mocked"]

  P -->|REST| CAT & BK & LNK
  R -->|REST| REC
  R -.->|SSE| REC
  CAT & BK & LNK & REC --> PG
  BK & LNK & REC -->|publish after commit| RD
  RD -->|subscribe| REC
  MSG --> PG
  MSG --> PROV
```

- **Postgres** holds everything that matters: slots, appointments, patient links, and the message
  schedule. The double-booking rule is enforced here.
- **Redis** is only for fan-out. A booking handled by one API instance is published to
  `clinic:<id>`; every instance forwards it to the receptionist screens connected to it. If Redis is
  down, screens fall back to their periodic refresh. No data is lost.
- **The API is stateless.** Any instance can serve any request, including SSE streams. Run as many
  as you like behind a load balancer.
- **Messaging** is a table in Postgres, claimed by workers with `FOR UPDATE SKIP LOCKED`.
  Scheduling a message is part of the booking transaction, so a booking can never exist without its
  confirmation message being scheduled.

At the 18-month scale this becomes: CDN for the web app, 3+ API instances, PgBouncer, a read
replica, Redis, and a proper queue for dispatch. That is all in [docs/INFRA.md](docs/INFRA.md),
with the peak math, sizing, and what breaks first at 10x.

### Data model

```mermaid
erDiagram
  clinics ||--o{ doctors : employs
  doctors ||--o{ slots : has
  slots ||--o{ appointments : "up to capacity"
  patients ||--o{ appointments : books
  appointments ||--|| appointment_links : "one link"
  appointments ||--o{ messages : "at most 3"
  doctors ||--o{ doctor_schedules : "weekly hours"
  doctors ||--o{ doctor_leave : "away on"
  clinics ||--o{ staff : employs
  staff ||--o{ audit_log : "acts in"
```

The schema is in [`apps/api/src/db/migrations`](apps/api/src/db/migrations), starting with
[`001_init.sql`](apps/api/src/db/migrations/001_init.sql). The parts that carry weight:

| Table | Constraint | Why |
|---|---|---|
| `slots` | `CHECK (booked_count <= capacity)` | Overbooking is impossible even if code is wrong |
| `appointments` | `UNIQUE (idempotency_key)` + `request_hash` | A retried request cannot create a second booking, and a reused key with different details is rejected |
| `appointments` | partial unique `(slot_id, patient_id) WHERE status <> 'cancelled'` | Same patient cannot take two seats in one overbooked slot |
| `appointment_links` | `token_hash` stores SHA-256 only | A database leak does not leak working links |
| `messages` | `UNIQUE (appointment_id, kind)` | One confirmation, one reminder, and one cancellation notice if the clinic cancels. Never more |
| `staff_sessions` | `token_hash` stores SHA-256 only | Same reasoning as links |
| `audit_log` | written in the same transaction as the change | The log and the data cannot disagree |
| `slots` | `closed_at`, never deleted | Leave and schedule changes close slots; cancelled appointments still point at them |

## How the key flows work

### Booking a slot

```mermaid
sequenceDiagram
  autonumber
  participant C as Patient (or receptionist)
  participant API
  participant PG as Postgres
  participant RD as Redis
  participant S as Reception screens

  C->>API: POST /bookings + Idempotency-Key
  API->>PG: key seen before? return that booking
  API->>PG: BEGIN
  API->>PG: upsert patient by phone
  API->>PG: UPDATE slots SET booked_count = booked_count + 1<br/>WHERE id = $1 AND booked_count < capacity<br/>AND starts_at > now() AND closed_at IS NULL
  alt 0 rows updated
    API->>PG: ROLLBACK
    API-->>C: 409 SLOT_FULL
  else 1 row updated
    API->>PG: INSERT appointment, link, messages
    API->>PG: COMMIT
    API->>RD: PUBLISH clinic:id
    RD-->>S: SSE event, board updates
    API-->>C: 201 + manage link
  end
```

The whole guarantee is step 5. Postgres row-locks the slot for the `UPDATE`. Concurrent bookings
for the same slot queue on that lock, and each one re-evaluates `booked_count < capacity` against
the committed row once it gets it. Once the seat is gone, every later request updates zero rows.

The patient upsert happens *before* the lock so the lock is held only for a few small inserts.
Publishing happens *after* commit, so screens never see a booking that later rolls back.

Why this approach over the alternatives (check-then-insert, `SELECT FOR UPDATE`, seat rows,
Redis locks, `SERIALIZABLE`) is laid out in [INFRA.md, section 3](docs/INFRA.md#3-never-double-book).

### Retries on bad networks

The client creates an `Idempotency-Key` when the patient picks a slot and reuses it for every
retry of that booking. On the server:

- Key seen before for the same slot: return the original booking and the same link (`200`,
  `replayed: true`).
- Key seen before with a different slot or phone number: `422 IDEMPOTENCY_KEY_REUSED`. The web app
  starts a new key if the patient corrects their number, so a typo never replays into the wrong
  person's booking.
- Two requests with the same key racing each other: one wins; the loser hits the unique constraint
  (or finds the seat gone), looks the key up, and returns the winner's booking. There is a test that
  fires 20 identical requests at once and checks that exactly one appointment exists.

Confirm and cancel are idempotent by design: confirming twice is fine, and cancelling twice gives
back one seat, not two.

### Confirm or cancel without logging in

```mermaid
sequenceDiagram
  participant P as Patient
  participant W as Web app (static)
  participant API
  participant PG as Postgres

  Note over P: WhatsApp: "...Confirm or cancel:<br/>https://.../#/a/k3J9xQ2mP8vL1nR5tY7wZa"
  P->>W: open link
  W->>API: GET /links/k3J9xQ2mP8vL1nR5tY7wZa
  API->>PG: look up sha256(token), check expiry
  API-->>W: clinic, doctor, time, status, canConfirm, canCancel
  P->>W: tap "Cancel appointment", then "Yes, cancel it"
  W->>API: POST /links/:token/cancel
  API->>PG: status = cancelled, booked_count - 1,<br/>skip pending reminders (one transaction)
  API-->>W: updated view
```

- The token is 22 URL-safe characters (~128 bits): `HMAC-SHA256(secret, link_id)`, truncated.
  It holds no appointment id, name or phone.
- Only `sha256(token)` is stored. Because the token is derived from the link id and a server
  secret, the server can rebuild it when it needs to (for a reminder message, or an idempotent
  replay) without ever storing it.
- Links expire a day after the appointment. Patients cannot cancel once it has started.
- The token sits after `#`, so browsers never send it to the static web host. The API scrubs it from
  request logs and sends `Cache-Control: no-store`.

### Phone bookings

The receptionist books from the board (`POST /reception/bookings`). It is the same booking
function, with `source = 'phone'` and an optional visit reason that only staff can see. The patient
gets the same WhatsApp/SMS link as someone who booked online, so from then on both kinds of
patients are handled identically. Messaging is mocked here, so the board shows the link that would
have been sent.

### Waitlist

```mermaid
sequenceDiagram
  participant X as Patient who cancels
  participant API
  participant W as First 3 on the waitlist
  X->>API: cancel (seat freed)
  API->>API: after commit: offer seat to first 3 waiting
  API-->>W: WhatsApp: "A time has opened... tap to book"
  W->>API: POST /waitlist/offers/:token/claim (all 3 at once)
  API->>API: normal booking path: conditional UPDATE
  API-->>W: one gets 201, two get SLOT_FULL ("still on the waitlist")
```

Offers are not holds. Holding a seat for one person means a held state, a timer, and a seat that
sits empty while they ignore the message. Offering to three at once and letting the booking
guarantee pick the winner fills the seat faster and adds no new concurrency logic. Offers lapse
after 20 minutes, and seats starting within 30 minutes are not offered at all.

### Live receptionist screen

The board loads the whole day in one request, then opens an SSE stream and applies events on top.
On every reconnect it reloads the day, and it also refreshes every 60 seconds. A missed event costs
at most a minute of staleness and never leaves wrong data on screen.

### Reminders

```mermaid
flowchart LR
  B[Booking transaction] -->|schedules| M[(messages table)]
  M -->|"due and appointment still live,<br/>claimed with FOR UPDATE SKIP LOCKED"| W[Worker on every API instance]
  W -->|WhatsApp utility template| OK[sent, cost recorded]
  W -->|failed| SMS[retry as SMS<br/>with backoff, max 3]
  X[Cancellation] -->|"skips pending and in-flight;<br/>clinic cancel adds a notice"| M
```

Two messages per appointment, plus a cancellation notice if the clinic cancels. With current Indian
prices that is ₹0.38 in the normal case and ₹0.78 in the worst case with SMS fallback, both with
GST. A message that is mid-send when the appointment is cancelled is dropped, not retried. The sourced prices are in
[INFRA.md, section 6](docs/INFRA.md#6-messaging-and-the-1-budget).

## Design decisions and trade-offs

| Decision | Why | Cost / what I gave up |
|---|---|---|
| **Atomic conditional `UPDATE` with a counter** | One statement, no app-level locking, easy to reason about, backed by a `CHECK` | Counter must stay in sync with appointment rows. It is only touched in the same transaction, and tests assert `booked_count == live appointments` after every concurrency run |
| **Postgres as the message queue** | 140k messages/day is small. One less system to run, and scheduling is transactional with the booking | Polling every 2 s. At 10x, move dispatch to SQS/BullMQ (INFRA section 8) |
| **Post-commit work is best effort** | Events and waitlist offers run after the response, tracked in memory and drained on graceful shutdown. Screens resync on reconnect and every 60 s | A crash right after a cancellation can lose that seat's waitlist offer, and a dropped event shows up to a minute late. A transactional outbox fixes both |
| **SSE, not WebSockets** | Traffic is one way. SSE works through every proxy and reconnects by itself | No client-to-server channel. Not needed: actions are plain REST calls |
| **Opaque HMAC-derived tokens, not JWTs** | Short enough for an SMS, no data inside, rebuildable without storing, and can be revoked server-side (`revoked_at`), which a JWT cannot. Nothing revokes them yet | One DB lookup per link open. Trivial |
| **Clinic comes from the session, never the URL** | Staff routes have no clinic id in the path. Every query filters on the session's clinic, and another clinic's appointment answers 404, same as a missing one | Staff who cover two clinics would need two accounts (or a clinic switcher later) |
| **SSE tickets instead of the session token in the URL** | `EventSource` cannot send headers. A one-minute HMAC ticket bound to the clinic keeps the long-lived token out of URLs and logs | The client reconnects itself (fresh ticket, backoff) instead of relying on the browser's built-in retry |
| **Opaque session tokens in localStorage, not cookies** | The web app and API are on different origins (GitHub Pages vs API host); bearer tokens avoid third-party cookie and CSRF issues | An XSS bug could read the token. The app renders no HTML from data, and sessions expire in 12 h |
| **Generous per-IP limits, strict per-patient and per-account limits** | Indian mobile carriers put many users behind one IP (carrier-grade NAT), so tight per-IP limits would block real patients at 9 a.m. Per IP: 300 bookings, 120 link calls, 20 sign-ins a minute, with client IPs taken only from a configured number of trusted proxies. Per staff account: 10 failed sign-ins per 15 minutes from any address. Per phone number: at most 3 upcoming online bookings, counted under the patient's row lock so racing requests cannot slip past | Without OTP, anyone can book 3 slots with someone else's number and lock them out of online booking (they can still book by phone). OTP on the number is the fix, and it also proves the patient owns the number the link goes to |
| **Hash routing on the web app** | Static hosting (GitHub Pages) cannot rewrite deep links. Also keeps tokens out of web server logs | Uglier URLs (`/#/a/...`) |
| **Preact in production, React in development** | Patient bundle goes from 73 KB to 13 KB gzipped. Matters on an ₹8,000 phone on 3G | Two runtimes to keep compatible. The app uses only basic hooks, and the build has been tested in the browser |
| **No web fonts** | Saves a round trip and 20 to 100 KB on slow networks | Less typographic personality. The design leans on size and tabular numbers instead |
| **Raw SQL with `pg`, no ORM** | The concurrency logic is the point of the exercise and should be readable as SQL | More boilerplate for simple reads |
| **Patient identified by phone number** | Matches how clinics already work, and phone bookings have nothing else | Shared family phones map to one patient record. Name is kept per record; a real system would add dependants |

## Product directives, and how each is met

| Directive | How |
|---|---|
| Confirm or cancel without the app or a login | Link in WhatsApp/SMS opens a small web page. The token in the link is the credential |
| Works for patients booked over the phone | Receptionist books on the board; the patient gets the identical link and flow |
| No extra work for staff; the screen is the source of truth | Patient actions land on the board live. Staff do nothing to see confirmations or cancellations |
| Never double-booked unless the doctor overbooks | Conditional `UPDATE` plus `CHECK` constraint; per-slot `capacity` for overbooking; proven by the load demo and tests |
| Works on an ₹8,000 phone on patchy data | 13 KB JS, 3 KB CSS, no fonts, system UI. Timeouts and safe retries with idempotency keys. Receptionist code is a separate chunk patients never download |
| Health data: links show the minimum | Link page shows clinic, doctor, time, status, actions. No name, phone, or reason. Tested: the view's keys are asserted exactly, and the reason is checked absent from views and messages |
| Messaging under ₹1 per appointment | Two utility messages, WhatsApp first; ₹0.38 normal, ₹0.78 worst case. Cost (before GST) stored per message, and the board shows messaging spend per appointment for the day |

## Goals: what moves each one, and what to watch

| Goal | What in this build moves it | Metric to watch |
|---|---|---|
| **No-shows 22% to 12%** | Confirmation link plus a timed reminder. Cancelling is one tap, so people cancel instead of not turning up, and the waitlist refills the seat. Unconfirmed appointments stand out on the board so staff can call them | No-shows, % confirmed and seats refilled from the waitlist, on the board per day |
| **Average wait 55 to 30 min** | "Running late" set by the receptionist shows on the patient's link, so patients arrive later instead of waiting. Check-in and call-in are one tap each on the board, so wait is measured, not guessed | Average and p90 wait on the board: called-in time minus slot start (or arrival, if late) |
| **Clinic cancellations 40/quarter to under 15** | Leave is entered once and closes the doctor's slots before patients book them, so known absences stop turning into cancellations. When leave lands on existing bookings, the receptionist sees exactly who is affected, early. Every cancellation records `cancelled_by` | Count where `cancelled_by = 'clinic'` per clinic per quarter; how many days ahead leave is entered | Count where `cancelled_by = 'clinic'`, per clinic per quarter |
| **App rating back to 4.2** | No install or login for the core jobs; fast pages; clear errors ("Someone just took 10:15. Pick another time.") | Store rating, and failed bookings or link errors per day |
| **Booking screen under 2 s at peak** | Tiny static bundle on a CDN; one indexed query per slot list with a 5 s cache header; booking path never waits on messaging or fan-out | p95 of slot-list and booking latency during 9 to 11 a.m.; real-user page load timing |

## API

All responses are JSON. Errors look like `{"error": {"code": "SLOT_FULL", "message": "..."}}`.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/clinics` | patient | |
| GET | `/clinics/:clinicId/doctors` | patient | |
| GET | `/doctors/:doctorId/slots?date=YYYY-MM-DD` | patient | free slots only, `Cache-Control: max-age=5` |
| POST | `/bookings` | patient | `Idempotency-Key` header. `201`, or `200` on replay. `409 SLOT_FULL` / `SLOT_IN_PAST` / `ALREADY_BOOKED` |
| GET | `/links/:token` | patient | minimal view. `404 LINK_INVALID`, `410 LINK_EXPIRED` |
| POST | `/links/:token/confirm` | patient | idempotent |
| POST | `/links/:token/cancel` | patient | idempotent, frees the seat. `409 TOO_LATE` after start |
| POST | `/waitlist` | patient | `{ doctorId, date, name, phone }`, returns your position |
| GET | `/waitlist/offers/:token` | patient | offer view: `open`, `taken`, `expired` or `claimed` |
| POST | `/waitlist/offers/:token/claim` | patient | books the offered seat through the normal booking path; retry-safe |
| POST | `/auth/login` | staff | `{ email, password }` returns a session token (12 h) |
| POST | `/auth/logout` | staff | revokes the session |
| GET | `/auth/me` | staff | who am I, which clinic |
| GET | `/reception/board?date=` | staff | doctors, slots, appointments and the day's numbers (wait, no-shows, cancellations, waitlist fills, message cost) for the staff member's clinic |
| POST | `/reception/stream-ticket` | staff | one-minute ticket for the SSE URL |
| GET | `/reception/stream?clinic=&ticket=` | staff | SSE: `appointment.upserted`, `slot.updated`, `doctor.updated`, `board.changed` |
| GET | `/reception/audit?appointmentId=` | staff | last 100 changes at this clinic: who, what, when |
| POST | `/reception/bookings` | staff | phone booking, optional `reason` |
| POST | `/reception/appointments/:id/:action` | staff | `confirm`, `cancel`, `check_in`, `call_in`, `complete`, `no_show` |
| PUT | `/reception/doctors/:id/running-late` | staff | `{ "minutes": 20 }`, applies to today only |
| GET / PUT | `/reception/doctors/:id/schedule` | staff | weekly hours: `{ rules: [{ weekday, startTime, endTime, slotMinutes, capacity }] }` |
| POST | `/reception/doctors/:id/leave` | staff | `{ startsOn, endsOn }`, closes slots, returns patients still booked |
| PUT | `/reception/slots/:id/capacity` | staff | `{ "capacity": 2 }`, the doctor's overbooking choice. `409` below seats taken |
| GET | `/healthz` | ops | checks the database |
| GET | `/dev/inbox?phone=` | demo | mocked messages for a number. Only when `DEV_INBOX=true` |

Appointment states:

```mermaid
stateDiagram-v2
  [*] --> booked
  booked --> confirmed: patient or clinic
  booked --> cancelled: patient or clinic
  confirmed --> cancelled: patient or clinic
  booked --> checked_in: clinic
  confirmed --> checked_in: clinic
  checked_in --> in_consultation: clinic (call in)
  in_consultation --> completed: clinic
  checked_in --> completed: clinic
  booked --> no_show: clinic
  confirmed --> no_show: clinic
  cancelled --> [*]
  completed --> [*]
  no_show --> [*]
```

## Project layout

```
apps/
  api/                         Node + Fastify + Postgres
    src/
      config.ts                env parsing (zod), fails fast on bad config
      server.ts                app factory: plugins, error mapping, routes
      main.ts                  entrypoint: migrate, seed, workers, graceful shutdown
      db/
        migrations/*.sql       forward-only SQL migrations
        migrate.ts             tiny migrator with an advisory lock
        seed.ts                demo clinics, doctors' weekly hours, staff logins (idempotent)
      lib/                     errors, tokens, phone numbers, time zones, event bus
      modules/
        booking/               the seat claim and idempotency
        appointments/          state machine, shared queries, event publishing
        links/                 patient view and actions by token
        catalog/               clinics, doctors, free slots
        auth/                  staff sessions, SSE tickets
        audit/                 audit log writes
        reception/             board, day numbers, phone booking, actions, SSE hub (all clinic-scoped)
        schedule/              weekly hours to slots, leave, hourly generator
        waitlist/              join, offer freed seats, claim
        messaging/             schedule plan, templates, provider, worker
    test/
      unit/                    pure logic
      integration/             against a real Postgres
    scripts/load-demo.ts       the 200-concurrent demo
  web/                         React + Vite (Preact in production)
    src/
      api.ts                   fetch with timeouts, safe retries, typed errors
      router.ts                hash routing
      pages/                   Book, Manage (patient link), Offer (waitlist), Reception and Inbox (lazy)
      components/TokenSlip.tsx
docs/
  INFRA.md                     infrastructure design for the 18-month scale
```

Each API module is an encapsulated Fastify plugin. Services take their dependencies (`db`, `bus`,
`config`, `log`) as an argument, so tests call them directly without HTTP.

## Testing

```bash
make check     # npm ci, typecheck both apps, all tests, production builds
make test      # tests only (starts Postgres in Docker if needed)
make demo      # load demo against a running API (API_URL=... to point elsewhere)
```

105 tests (`make check` on 27 Nov 2026): 44 unit, 61 integration against real Postgres. The ones
that matter most:

| Test | What it proves |
|---|---|
| 200 concurrent bookings, capacity 1 | exactly 1 succeeds, 199 get `SLOT_FULL`, `booked_count` = live appointments = 1 |
| 50 concurrent, capacity 3 | exactly 3 succeed (doctor-chosen overbooking) |
| 100 concurrent on a seat freed by cancellation | exactly 1 succeeds |
| 20 identical requests at once, same idempotency key | one appointment, all 20 get it back |
| Cancel twice | seat returned once, reminders skipped |
| Patient link view | keys asserted exactly; name, phone and reason absent |
| Message worker, 3 workers in parallel | each due message sent exactly once |
| WhatsApp failure | retried as SMS with backoff |
| Cancel while a message is mid-send | message dropped, not retried |
| Clinic cancels | patient gets a cancellation notice, without the visit reason |
| Reused idempotency key, different phone | rejected with `422` |
| Staff of clinic A act on clinic B (cancel, book, delay, capacity) | `404` every time, nothing changes |
| Reception routes without a session, or after logout | `401` |
| 6 concurrent online bookings by one phone | exactly 3 succeed, 3 get `BOOKING_LIMIT` |
| 22 sign-in attempts from one address, even with a faked `X-Forwarded-For` | the 21st onwards get `429` |
| 11 wrong passwords for one account from 11 addresses | the 11th gets `429`, and so does the right password until the window passes |
| Change a doctor's hours | empty slots outside the new hours close, booked ones stay, old hours reopen if restored |
| Leave on a day with a booking | slots close, booking a closed slot gives `SLOT_CLOSED`, the patient is listed, the generator does not reopen it |
| One waiter holding offers for two freed seats | claims one, the second claim is refused |
| Freed seat with 4 people waiting | 3 offers go out; when all 3 tap at once exactly 1 books, the others see `taken` |
| Offer whose seat is taken before the message goes | message skipped, not sent |
| Day numbers for a mixed day (confirmed, no-show, both kinds of cancellation, one called in late) | every figure exact, early arrival not counted as waiting |
| Audit log after a phone booking, patient confirm and clinic cancel | three entries, right actor and staff name |

The load demo is different from the tests: it goes over real HTTP, through the full stack, with
the "freed slot" scenario from the brief (book, cancel, then 200 go for it).

## Configuration and deployment

API (`apps/api/.env.example`):

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres. `?sslmode=require` turns on TLS for managed providers |
| `REDIS_URL` | Optional. Without it events stay in-process (fine for one instance) |
| `CORS_ORIGINS` | Comma separated, e.g. `https://<user>.github.io` |
| `PUBLIC_WEB_URL` | Base URL of the web app, used to build patient links |
| `LINK_SECRET` | Long random string. Required in production. Rotating it voids all links |
| `SEED_ON_START` | `true` to create the demo clinics, doctors' hours and staff logins on boot. Slots are generated from doctors' hours either way |
| `TRUST_PROXY_HOPS` | proxies in front of the API: `0` direct (default), `1` behind one load balancer. Client IPs, and so rate limits, depend on this being exact |
| `RATE_LIMIT`, `RATE_LIMIT_BOOKINGS_PER_MIN` | per-IP limits on public endpoints (on, 300 bookings/min by default; compose raises it for the load demo) |
| `SEED_STAFF_PASSWORD` | password for the seeded receptionist accounts (default `clinic-demo-123`) |
| `DEV_INBOX` | demo only: serves `/dev/inbox` so reviewers can read the mocked messages (on in compose, off by default) |
| `MESSAGE_WORKER` | `false` to run an API instance without the message worker |
| `DB_POOL_MAX`, `PORT`, `LOG_LEVEL` | the usual |

Web (`apps/web/.env.example`), read at build time:

| Variable | Purpose |
|---|---|
| `VITE_API_URL` | Where the API lives |
| `VITE_BASE` | Path the app is served from: `/` locally, `/<repo>/` on GitHub Pages |

Hosting plan: the web app is static and goes on GitHub Pages (hash routing means patient links
work without server rewrites). The API runs as one container on any host that runs Docker, with
managed Postgres and Redis.

> **A hosted demo holds only made-up data.** The demo receptionist password is published in this
> README so reviewers can sign in, and `DEV_INBOX` lets anyone read the mocked messages for a
> number. For anything that is not a demo: set `SEED_STAFF_PASSWORD`, keep `DEV_INBOX` off, and
> set `TRUST_PROXY_HOPS` to the real number of proxies.

## Out of scope

Left out on purpose to keep the build small and correct:

- **Staff account management.** Accounts come from the seed. There is no sign-up, password reset,
  or roles beyond receptionist.
- **Real WhatsApp/SMS delivery.** The provider is a mock behind an interface; templates, cost
  tracking, retries and fallback are real.
- **Holidays and one-off extra sessions.** Leave covers absences; a clinic-wide holiday calendar and
  ad hoc extra hours are not built.
- **Rescheduling, payments, multiple languages.** Leaving the waitlist early is also not built;
  entries simply lapse with the day.
- **Bot protection** (CAPTCHA or device checks) on public booking. Rate limits are in, but they
  slow a script down rather than stop it.
- **Transactional outbox** for events; the periodic resync covers it at this size.

## What I would do next

1. Hindi and regional-language templates and UI.
2. Outbox plus per-clinic Redis subscriptions (INFRA section 8).
3. Offline-tolerant patient page: cache the last view so the slip opens with no signal.

## Time

All times IST.

| | |
|---|---|
| Started | Fri 27 Nov 2026, 20:16 |
| Backend, tests, load demo | |
| Web app | |
| Infra doc, README | |
| Finished | |
| Total | |

AI tools: this was built with Claude Code as a pair programmer. I set the approach and
constraints, reviewed the code and decisions, and ran everything locally. Every number in this
README comes from a command that was actually run, and says how to reproduce it.

# Clinic booking

Appointment booking for a network of clinics. Patients book online or over the phone, get a
confirmation with a link, and cancel from it without an app or a login, and the receptionist's screen updates live as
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

**Live demo:** [aman035.github.io/clinic-booking](https://aman035.github.io/clinic-booking/) ·
[receptionist board](https://aman035.github.io/clinic-booking/#/reception) (logins below) ·
[mock phone inbox](https://aman035.github.io/clinic-booking/#/inbox). The API runs on a free
instance that sleeps when idle, so the first load can take up to a minute. The load demo against
it: `API_URL=https://clinic-booking-api-8d3l.onrender.com npm run demo` printed
`1 succeeded, 199 rejected` on 29 Nov 2026 (latency there reflects the free tier, not the design).

- **Problem statement** (scale, product directives, goals): [docs/PROBLEM.md](docs/PROBLEM.md)
- **System design** as an HLD (requirements, estimations, API design, architecture, drawbacks,
  improvements) for the 18-month target of 1,500 clinics and 1,000 bookings a minute:
  [docs/DESIGN.md](docs/DESIGN.md)

---

## Contents

1. [Quick start](#quick-start)
2. [How each directive is met](#how-each-directive-is-met)
3. [Architecture](#architecture)
4. [Never double-booking](#never-double-booking)
5. [The other key flows](#the-other-key-flows)
6. [Goals: what moves each one](#goals-what-moves-each-one)
7. [Design decisions and trade-offs](#design-decisions-and-trade-offs)
8. [Beyond the brief](#beyond-the-brief)
9. [Testing](#testing)
10. [Reference: API, layout, configuration](#reference)
11. [Out of scope and known gaps](#out-of-scope-and-known-gaps)
12. [What I would do next](#what-i-would-do-next)

---

## Quick start

You need Docker and Node 20+.

```bash
make up      # Postgres, Redis, API and web app in Docker, seeded with demo clinics
make demo    # 200 concurrent bookings on one freed slot
make check   # install, typecheck, run all tests, build
make down
make db-ui   # optional: database viewer (Adminer) at http://localhost:8081
make psql    # optional: psql shell in the Postgres container
```

| | URL |
|---|---|
| Patient booking | http://localhost:8080 |
| Receptionist board | http://localhost:8080/#/reception |
| Mock phone inbox (what patients receive) | http://localhost:8080/#/inbox |
| API health | http://localhost:3000/healthz |

Receptionist logins, one per clinic (the same on the live demo): `reception@indiranagar.example`,
`reception@koramangala.example`, `reception@whitefield.example`, password `clinic-demo-123`.

A two-minute tour: sign in to the board as `reception@indiranagar.example` and pick tomorrow. In
another window, book Dr. Meera Rao from the patient app. The booking appears on the board within a
second. Open the mock inbox with the number you used, follow the link, and cancel: the board
updates again and the seat is free.

## How each directive is met

| Directive | How |
|---|---|
| Confirm or cancel without the app or a login | The booking is the confirmation: the patient gets it on WhatsApp/SMS straight away, with a link to a small web page where they can cancel or book another time. The opaque token in the link is the credential (see the assumption below) |
| Works for patients booked over the phone | The receptionist books on the board; the patient gets the identical link and flow |
| No extra work for staff; the screen is the source of truth | Patient bookings and cancellations land on the board live. Staff do nothing to see them |
| Never double-booked unless the doctor overbooks | One conditional `UPDATE` plus a `CHECK` constraint; per-slot `capacity` for overbooking. Proven by the load demo and concurrency tests |
| Works on an ₹8,000 phone on patchy data | 13 KB of JS and 4 KB of CSS gzipped, no web fonts. Timeouts and safe retries with idempotency keys. Staff screens are separate chunks patients never download |
| Health data: links show the minimum | The link page shows clinic, doctor, time, status and actions. No name, phone or reason. Tests assert the exact keys and check the reason never appears in views or messages |
| Messaging under ₹1 per appointment | Two utility messages, WhatsApp first: ₹0.38 normally, ₹0.78 worst case with SMS fallback, both with GST. Sourced prices in [design 6.2](docs/DESIGN.md#62-messaging-and-the-1-budget) |

**Assumption.** The brief asks that a patient can "confirm or cancel" without the app or a login. I
read "confirm" as the booking being confirmed: the booking itself is the confirmation, sent at once
with the link. I deliberately did not add a second "confirm you're coming" step, because asking
someone to confirm a booking they made seconds ago adds a tap and confuses more than it helps. If
attendance confirmation were wanted, it would be one optional button in the day-before reminder.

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
    LNK[links<br/>view / cancel by token]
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

- **Postgres** holds everything that matters: slots, appointments, patient links and the message
  schedule. The double-booking rule is enforced here.
- **Redis** is only for fan-out. A booking handled by one API instance is published to
  `clinic:<id>`, and every instance forwards it to the receptionist screens connected to it. If
  Redis is down, screens fall back to their periodic refresh and no data is lost.
- **Live updates use SSE (Server-Sent Events):** the board opens one long-lived HTTP request and
  the server pushes a small text event down it whenever something changes. It is one-way, built
  into browsers (`EventSource`), and reconnects on its own.
- **The API is stateless.** Any instance can serve any request, including SSE streams.
- **Messaging** is a table in Postgres, claimed by workers with `FOR UPDATE SKIP LOCKED`.
  Scheduling a message is part of the booking transaction, so a booking cannot exist without its
  confirmation being scheduled.

At the 18-month scale this becomes a CDN for the web app, 3+ API instances, PgBouncer, a read
replica, Redis, and a proper queue for dispatch. The peak math, sizing and what breaks first at
10x are in [docs/DESIGN.md](docs/DESIGN.md).

### Data model

```mermaid
erDiagram
  clinics ||--o{ doctors : employs
  doctors ||--o{ slots : has
  slots ||--o{ appointments : "up to capacity"
  patients ||--o{ appointments : books
  appointments ||--|| appointment_links : "one link"
  appointments ||--o{ messages : "at most 3"
```

The constraints that carry weight (full schema in
[`apps/api/src/db/migrations`](apps/api/src/db/migrations)):

| Table | Constraint | Why |
|---|---|---|
| `slots` | `CHECK (booked_count <= capacity)` | Overbooking is impossible even if code is wrong |
| `appointments` | `UNIQUE (idempotency_key)` plus a request fingerprint | A retry cannot create a second booking, and a reused key with different details is rejected |
| `appointments` | partial unique `(slot_id, patient_id) WHERE status <> 'cancelled'` | One patient cannot take two seats in an overbooked slot |
| `appointment_links` | stores only `sha256(token)` | A database leak does not leak working links |
| `messages` | `UNIQUE (appointment_id, kind)` | One confirmation, one reminder, one clinic-cancellation notice. Never more |

## Never double-booking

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
for the same slot queue on that lock, and each re-evaluates `booked_count < capacity` against the
committed row once it gets it. Once the seat is gone, every later request updates zero rows. The
`CHECK` constraint backs this up at the schema level.

The patient upsert happens before the lock, so the lock is held only for a few small inserts.
Publishing happens after commit, so screens never see a booking that later rolls back, and a slow
Redis never slows a booking down.

**Overbooking** is the same mechanism with `capacity > 1`, which the doctor sets.

**Retries on bad networks.** The client makes an `Idempotency-Key` when the patient picks a slot
and reuses it for every retry. A repeat returns the original booking and link (`200`,
`replayed: true`). The same key with a different slot or phone is rejected (`422`). Two requests
with the same key racing each other resolve to one booking: the loser hits the unique constraint
or finds the seat gone, looks the key up, and returns the winner's booking. A test fires 20
identical requests at once and checks exactly one appointment exists.

Why this over check-then-insert, `SELECT FOR UPDATE`, seat rows, Redis locks or `SERIALIZABLE`:
[design 6.1](docs/DESIGN.md#61-never-double-book).

## The other key flows

### Cancel without logging in

```mermaid
sequenceDiagram
  participant P as Patient
  participant W as Web app (static)
  participant API
  participant PG as Postgres

  Note over P: WhatsApp: "...is confirmed for Mon 9:45 am.<br/>To cancel or pick another time: https://.../#/a/k3J9xQ2mP8vL1nR5tY7wZa"
  P->>W: open link
  W->>API: GET /links/k3J9xQ2mP8vL1nR5tY7wZa
  API->>PG: look up sha256(token), check expiry
  API-->>W: clinic, doctor, time, status, canCancel
  P->>W: tap "Cancel appointment", then "Yes, cancel it"
  W->>API: POST /links/:token/cancel
  API->>PG: status = cancelled, booked_count - 1,<br/>skip pending reminders (one transaction)
  API-->>W: updated view
```

- The token is 22 URL-safe characters (about 128 bits): `HMAC-SHA256(secret, link_id)`,
  truncated. It holds no appointment id, name or phone.
- Only `sha256(token)` is stored. Because the token is derived from the link id and a server
  secret, the server can rebuild it for a reminder or an idempotent replay without storing it.
- Links expire a day after the appointment, and patients cannot cancel once it has started.
- The token sits after `#`, so browsers never send it to the static web host. The API scrubs it
  from logs and sends `Cache-Control: no-store`.
- Cancel is idempotent: cancelling twice gives back one seat, not two.
- After cancelling, "Book another time" opens the booking page with the same doctor selected.

### Phone bookings

The receptionist books from the board. It is the same booking function with `source = 'phone'`
and an optional visit reason only staff can see. The patient gets the same link as an online
booking, so from then on both are handled identically.

### Live receptionist screen

The board loads the day in one request, then opens an SSE stream and applies events on top. On
every reconnect it reloads the day, and it also refreshes every 60 seconds. A missed event costs at
most a minute of staleness, never wrong data.

### Reminders

```mermaid
flowchart LR
  B[Booking transaction] -->|schedules| M[(messages table)]
  M -->|"due and appointment still live,<br/>claimed with FOR UPDATE SKIP LOCKED"| W[Worker on every API instance]
  W -->|WhatsApp utility template| OK[sent, cost recorded]
  W -->|failed| SMS[retry as SMS<br/>with backoff, max 3]
  X[Cancellation] -->|"skips pending and in-flight,<br/>clinic cancel adds a notice"| M
```

Each appointment gets its confirmation with the link right away and one reminder: 24 hours before
if it was booked more than a day ahead, 2 hours before if booked 3 to 25 hours ahead, and none if
booked closer than that (the confirmation has just gone out). If the clinic cancels, the patient also gets a notice. A
message that is mid-send when the appointment is cancelled is dropped, not retried.

## Goals: what moves each one

| Goal | What moves it | Metric to watch |
|---|---|---|
| **No-shows 22% to 12%** | The confirmation and a reminder the day before both carry a one-tap cancel, so people who can't come cancel instead of not turning up, and the seat goes straight back on sale | No-shows per day on the board; cancellations made more than 2 h ahead |
| **Average wait 55 to 30 min** | "Running late", set by the receptionist, shows on the patient's link so they come later instead of waiting. Check-in and call-in are one tap each, so wait is measured, not guessed | Average wait on the board: call-in time minus slot start (or arrival, if late) |
| **Clinic cancellations 40/quarter to under 15** | Leave is entered once and closes the doctor's slots before patients book them. When leave lands on existing bookings, the receptionist sees who is affected, early | Cancellations where `cancelled_by = 'clinic'`, per clinic per quarter |
| **App rating back to 4.2** | No install or login for the core jobs, fast pages, plain errors ("Someone just took 10:15. Pick another time.") | Store rating; failed bookings and link errors per day |
| **Booking screen under 2 s at peak** | Tiny static bundle on a CDN; one indexed query per slot list with a 5 s cache header; the booking path never waits on messaging or fan-out | p95 of slot-list and booking latency, 9 to 11 a.m.; real-user page load |

## Design decisions and trade-offs

| Decision | Why | Cost / what I gave up |
|---|---|---|
| **Atomic conditional `UPDATE` with a counter** | One statement, no app-level locking, easy to reason about, backed by a `CHECK` | The counter must stay in sync with appointment rows. It is only touched in the same transaction, and tests assert `booked_count` equals live appointments after every concurrency run |
| **Postgres as the message queue** | 140k messages/day is small. One less system to run, and scheduling is transactional with the booking | Polling every 2 s. At 10x, dispatch moves to SQS or BullMQ ([design 8.1](docs/DESIGN.md#81-what-breaks-first-at-10x-10000-bookings-a-minute)) |
| **Events published after commit, best effort** | Events run after the response, tracked in memory and drained on graceful shutdown. Screens resync on reconnect and every 60 s | A dropped event shows up on the board up to a minute late. A transactional outbox fixes this |
| **SSE, not WebSockets** | Traffic is one way. SSE passes through every proxy and reconnects by itself | No client-to-server channel. Not needed: actions are plain REST calls |
| **Opaque HMAC-derived link tokens, not JWTs** | Short enough for an SMS, no data inside, rebuildable without storing, and revocable server-side | One database lookup per link open. Trivial |
| **Hash routing on the web app** | Static hosting (GitHub Pages) cannot rewrite deep links, and tokens stay out of web server logs | Uglier URLs (`/#/a/...`) |
| **Preact in production, React in development** | The patient bundle goes from 73 KB to 13 KB gzipped, which matters on a cheap phone on 3G | Two runtimes to keep compatible. The app uses only basic hooks, and the production build was tested in the browser |
| **No web fonts** | Saves a round trip and 20 to 100 KB on slow networks | Less typographic personality; the design leans on size and tabular numbers instead |
| **Raw SQL with `pg`, no ORM** | The concurrency logic is the point and should read as SQL | More boilerplate for simple reads |
| **Patient identified by phone number** | Matches how clinics already work; phone bookings have nothing else | A shared family phone maps to one patient record. A real system would add dependants |

## Beyond the brief

These go past what was asked. Each is small, tested, and tied to a directive or a goal; none of
them changes the core design above.

**Staff sign-in, clinic scoping and an audit log.** Needed before anything is hosted: without it,
anyone could read and edit any clinic's board. Each receptionist has an account and only ever sees
their own clinic; the clinic comes from the session, never the URL, and another clinic's data
answers `404`. Every change is written to an audit log in the same transaction as the change. SSE
cannot send headers, so the screen trades its session for a one-minute ticket bound to its clinic
and session, and signing out closes the stream.

**Rate limits sized for Indian mobile networks.** Carriers put many users behind one IP, so per-IP
limits are generous (300 bookings, 120 link calls, 20 sign-ins a minute) and client IPs are taken
only from a configured number of trusted proxies. The real controls are per account (10 failed
sign-ins per 15 minutes) and per patient (at most 3 upcoming online bookings per phone, counted
under the patient's row lock so racing requests cannot slip past).

**Doctors' hours and leave.** Slots are generated 14 days ahead from each doctor's weekly hours,
edited as blocks ("9:00 to 1:00, 15 min slots, 1 seat, Mon to Sat"), by an hourly job; an advisory lock means one instance does it. Editing hours never touches slots
with patients. Leave closes slots before anyone can book them and lists the patients already
booked, which is the main lever on clinic cancellations.

**Call-in and the day's numbers.** Check-in, then call-in, then done, each timestamped. A no-show
can only be marked once the appointment time has started. The board shows the day in two groups,
each figure with a plain explanation on hover:

- *Today's visits:* booked (not arrived yet), waiting, with doctor, seen, no-shows.
- *Against the goals:* average wait (appointment time, or arrival if late, to being called in;
  only patients already called in count), cancelled by patient, cancelled by clinic, and
  messaging spend per appointment that went ahead.

**Mock phone inbox.** Messaging is mocked, so `#/inbox` shows what a number would have received,
with working links. It is opt-in (`DEV_INBOX`), on in the local compose only.

## Testing

```bash
make check     # npm ci, typecheck both apps, all tests, production builds
make test      # tests only (starts Postgres in Docker if needed)
make demo      # load demo against a running API (API_URL=... to point elsewhere)
```

97 tests (`make check` on 28 Nov 2026): 43 unit, 54 integration against a real Postgres. Every
number in this README comes from one of these commands. The tests that matter most:

| Test | What it proves |
|---|---|
| 200 concurrent bookings, capacity 1 | exactly 1 succeeds, 199 get `SLOT_FULL`, `booked_count` = live appointments = 1 |
| 50 concurrent, capacity 3 | exactly 3 succeed (doctor-chosen overbooking) |
| 100 concurrent on a seat freed by cancellation | exactly 1 succeeds |
| 20 identical requests at once, same idempotency key | one appointment, all 20 get it back |
| Cancel twice | seat returned once, reminders skipped |
| Patient link view | keys asserted exactly; name, phone and reason absent |
| 3 message workers in parallel | each due message sent exactly once |
| Cancel while a message is mid-send | message dropped, not retried |
| No-show before the appointment time | refused with `TOO_EARLY`; allowed once it has started |
| Patient checked in before their confirmation went out | unsent messages are dropped |
| Staff of clinic A act on clinic B | `404` every time, nothing changes |
| Faked `X-Forwarded-For` on sign-in | still rate limited |

The load demo complements the tests: it runs over real HTTP through the full stack, with the
brief's scenario of a freed slot (book, cancel, then 200 go for it).

## Reference

<details>
<summary><b>API</b></summary>

All responses are JSON. Errors look like `{"error": {"code": "SLOT_FULL", "message": "..."}}`.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/clinics` | patient | |
| GET | `/clinics/:clinicId/doctors` | patient | |
| GET | `/doctors/:doctorId/slots?date=YYYY-MM-DD` | patient | free slots only, `Cache-Control: max-age=5` |
| POST | `/bookings` | patient | `Idempotency-Key` header. `201`, or `200` on replay. `409 SLOT_FULL` / `SLOT_IN_PAST` / `SLOT_CLOSED` / `ALREADY_BOOKED` / `BOOKING_LIMIT` |
| GET | `/links/:token` | patient | minimal view. `404 LINK_INVALID`, `410 LINK_EXPIRED` |
| POST | `/links/:token/cancel` | patient | idempotent, frees the seat. `409 TOO_LATE` after start |
| POST | `/auth/login` | staff | `{ email, password }`, returns a 12 h session token |
| POST | `/auth/logout` | staff | revokes the session and closes its streams |
| GET | `/auth/me` | staff | who am I, which clinic |
| GET | `/reception/board?date=` | staff | doctors, slots, appointments and the day's numbers, for the session's clinic |
| POST | `/reception/stream-ticket` | staff | one-minute ticket for the SSE URL |
| GET | `/reception/stream?clinic=&ticket=` | staff | SSE: `appointment.upserted`, `slot.updated`, `doctor.updated`, `board.changed` |
| POST | `/reception/bookings` | staff | phone booking, optional `reason` |
| POST | `/reception/appointments/:id/:action` | staff | `cancel`, `check_in`, `call_in`, `complete`, `no_show` |
| PUT | `/reception/doctors/:id/running-late` | staff | `{ "minutes": 20 }`, today only |
| GET / PUT | `/reception/doctors/:id/schedule` | staff | weekly hours: `{ rules: [{ weekday, startTime, endTime, slotMinutes, capacity }] }` |
| POST | `/reception/doctors/:id/leave` | staff | `{ startsOn, endsOn }`, closes slots, returns patients still booked |
| PUT | `/reception/slots/:id/capacity` | staff | `{ "capacity": 2 }`. `409` below seats taken |
| GET | `/reception/audit?appointmentId=` | staff | last 100 changes at this clinic |
| GET | `/healthz` | ops | checks the database |
| GET | `/dev/inbox?phone=` | demo | mocked messages for a number, only with `DEV_INBOX=true` |

Appointment states:

```mermaid
stateDiagram-v2
  [*] --> booked
  booked --> cancelled: patient or clinic
  booked --> checked_in: clinic
  checked_in --> in_consultation: clinic (call in)
  in_consultation --> completed: clinic
  checked_in --> completed: clinic
  booked --> no_show: clinic
  cancelled --> [*]
  completed --> [*]
  no_show --> [*]
```

</details>

<details>
<summary><b>Project layout</b></summary>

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
        seed.ts                demo clinics, doctors' hours, staff logins (idempotent)
      lib/                     errors, tokens, phones, time zones, event bus, rate limits
      modules/
        booking/               the seat claim and idempotency
        appointments/          state machine, shared queries, event publishing
        links/                 patient view and actions by token
        catalog/               clinics, doctors, free slots
        messaging/             schedule plan, templates, provider, worker
        reception/             board, day numbers, phone booking, actions, SSE hub
        auth/                  staff sessions, stream tickets
        audit/                 audit log writes
        schedule/              weekly hours to slots, leave, hourly generator
    test/
      unit/                    pure logic
      integration/             against a real Postgres
    scripts/load-demo.ts       the 200-concurrent demo
  web/                         React + Vite (Preact in production)
    src/
      api.ts                   fetch with timeouts, safe retries, typed errors
      router.ts                hash routing
      pages/                   Book, Manage (patient link), Reception and Inbox (lazy)
docs/
  PROBLEM.md                   the problem statement: scale, directives, goals
  DESIGN.md                    system design (HLD) for the 18-month scale
```

Each API module is an encapsulated Fastify plugin. Services take their dependencies (`db`, `bus`,
`config`, `log`) as an argument, so tests call them directly without HTTP.

</details>

<details>
<summary><b>Configuration and deployment</b></summary>

API (`apps/api/.env.example`):

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres. `?sslmode=require` turns on TLS for managed providers |
| `REDIS_URL` | Optional. Without it events stay in-process (fine for one instance) |
| `CORS_ORIGINS` | Comma separated, e.g. `https://<user>.github.io` |
| `PUBLIC_WEB_URL` | Base URL of the web app, used to build patient links |
| `LINK_SECRET` | Long random string. Required in production. Rotating it voids all links |
| `TRUST_PROXY_HOPS` | Proxies in front of the API: `0` direct (default), `1` behind one load balancer. Rate limits depend on this being exact |
| `RATE_LIMIT`, `RATE_LIMIT_BOOKINGS_PER_MIN` | Per-IP limits (on, 300 bookings/min by default; compose raises it for the load demo) |
| `SEED_ON_START` | `true` to create the demo clinics, doctors' hours and staff logins on boot |
| `SEED_STAFF_PASSWORD` | Password for the seeded receptionist accounts (default `clinic-demo-123`) |
| `DEV_INBOX` | Demo only: serves `/dev/inbox` |
| `MESSAGE_WORKER` | `false` to run an instance without the message worker |
| `DB_POOL_MAX`, `PORT`, `LOG_LEVEL` | the usual |

Web (`apps/web/.env.example`), read at build time:

| Variable | Purpose |
|---|---|
| `VITE_API_URL` | Where the API lives |
| `VITE_BASE` | Path the app is served from: `/` locally, `/<repo>/` on GitHub Pages |

**Deploying (free tiers):** web app on GitHub Pages, API on Render, Postgres on Neon. One API
instance, so no Redis: live updates use the in-process event bus. Everything is set up by
[`render.yaml`](render.yaml) and [`.github/workflows/pages.yml`](.github/workflows/pages.yml),
both deploying from the `deploy` branch.

1. **Neon:** create a project in the Singapore region (next to Render's) and copy the **direct**
   connection string, not the `-pooler` one. The migrator and slot generator use session-level
   advisory locks, which a transaction-mode pooler does not support.
2. **Render:** New > Blueprint, pick this repo. When asked, set `DATABASE_URL` (from Neon),
   `PUBLIC_WEB_URL` (`https://<user>.github.io/<repo>`) and `CORS_ORIGINS`
   (`https://<user>.github.io`). `LINK_SECRET` is generated for you.
3. **GitHub:** add the repository variable `API_URL` (the Render URL), and under Settings > Pages
   serve from the `gh-pages` branch. Push to `deploy` (or run the workflow) to publish the web app.
4. Check it: `API_URL=https://<render-url> npm run demo`.

Render's free plan sleeps after about 15 minutes idle; the first request after that takes about a
minute while it wakes. Open the app a few minutes before showing it.

> **A hosted demo holds only made-up data.** The demo password is published here so reviewers can
> sign in, and `DEV_INBOX` lets anyone read the mocked messages for a number. For anything that is
> not a demo: set `SEED_STAFF_PASSWORD`, keep `DEV_INBOX` off, and set `TRUST_PROXY_HOPS` to the
> real number of proxies.

</details>

## Out of scope and known gaps

Left out on purpose to keep the build small and correct:

- **Real WhatsApp/SMS delivery.** The provider is a mock behind an interface; templates, cost
  tracking, retries and fallback are real.
- **OTP on the patient's phone number.** Without it, anyone can book 3 slots with someone else's
  number and lock them out of online booking (they can still book by phone). OTP also proves the
  patient owns the number the link goes to.
- **Staff account management.** Accounts come from the seed: no sign-up, password reset, or roles
  beyond receptionist.
- **Holidays and one-off extra sessions.** Leave covers absences; there is no clinic-wide holiday
  calendar.
- **Waitlist.** When a day is full the patient is told to try another day. A waitlist that offers a
  freed seat to the first few people waiting, by message, through the same booking path (first tap
  wins), is the natural next step. Left out to keep the build focused on the brief.
- **Rescheduling as one action, payments, multiple languages.**
- **Bot protection** (CAPTCHA, device checks). Rate limits slow a script down rather than stop it.
- **Transactional outbox.** Post-commit events are best effort (see trade-offs).

## What I would do next

1. OTP on online booking, which closes the number-squatting gap above.
2. Hindi and regional-language templates and UI.
3. Outbox plus per-clinic Redis subscriptions ([design 8](docs/DESIGN.md#8-what-we-can-improve)).
4. Offline-tolerant patient page: cache the last view so the slip opens with no signal.

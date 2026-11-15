# ReachInbox email scheduler

A TypeScript monorepo for scheduling multi-recipient outreach. PostgreSQL is authoritative; BullMQ and Redis provide durable execution and distributed send coordination; the React dashboard provides campaign composition and monitoring.

## Start locally

Requirements: Node.js 20+, Docker Desktop with at least 2 GB available for Elasticsearch, and Google OAuth credentials for sign-in.

1. Start infrastructure: `docker compose up -d`. Development defaults point to the included Compose database and use an ephemeral session secret, so the app can start without `.env`.
2. For Google/Slack/SMTP integrations, copy `.env.example` to `.env` and configure credentials. Production requires explicit `DATABASE_URL` and `SESSION_SECRET`; `SESSION_SECRET` must be at least 32 characters. `TOKEN_ENCRYPTION_KEY` must be 64 hex characters (generate with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`).
3. Install packages: `npm install`.
4. Generate Prisma client and migrate: `npm run db:generate` then `npm run db:migrate`.
5. Start API and web: `npm run dev`.
6. Open http://localhost:5173. Google sign-in requires an authorized OAuth web client with callback `http://localhost:4000/auth/google/callback` and frontend origin `http://localhost:5173`.

For a test SMTP account, create an account at https://ethereal.email and set `ETHEREAL_USER` / `ETHEREAL_PASSWORD`. Ethereal captures test email and does not deliver to real inboxes. Each email row shows a preview link when available. Add one or more sender addresses through `POST /api/senders` after signing in.

## Architecture

- `apps/web`: React, Vite, TypeScript and Tailwind-compatible design tokens/CSS; typed fetch helpers, recipient parsing and responsive campaign dashboard.
- `apps/api`: Express API, Google OAuth sessions, validation, tenant ownership, Prisma 7 persistence with the PostgreSQL driver adapter, BullMQ queue/worker, SMTP, Slack and Elasticsearch integrations. Prisma 7's generated client is written under `apps/api/src/generated` by `npm run db:generate` and is not committed.
- `apps/api/prisma`: User, Sender, Email and Outbox schema. Every scheduled email and its outbox row commit in one database transaction.
- Redis persists BullMQ jobs using AOF. The outbox dispatcher recovers unpublished rows and uses deterministic IDs. Its short recovery interval is for publication recovery; BullMQ delayed jobs are the primary scheduler.
- SIGINT/SIGTERM stops HTTP intake, closes the worker and queue, quits Redis and disconnects Prisma.
- PostgreSQL remains authoritative. Elasticsearch search is opportunistic with PostgreSQL fallback; `POST /api/search/reindex` rebuilds up to 5,000 rows for the signed-in user.
- Bull Board is mounted at `/admin/queues` and requires an authenticated session.

## Scheduling and reliability

`POST /api/emails` accepts `{senderId, recipients, subject, body, startAt, spacingMs, hourlyLimit}`. It checks tenant ownership, filters malformed recipients, caps a batch at 1,000 and creates a sequence of scheduled timestamps. The server's `MIN_SEND_INTERVAL_MS` is a lower bound. The global spacing timestamp and per-sender hourly counter are updated atomically in one Redis Lua script, safe across workers sharing that Redis. An optional `hourlyLimit` updates the sender's configured cap (default `SENDER_HOURLY_LIMIT`). Jobs reaching quota are delayed until the next UTC hour; BullMQ rate-limit handling keeps the job pending. Redis must be shared by all API/worker replicas.

The dispatcher publishes at most 200 outbox entries per pass; later passes continue. On 1,000 simultaneously due messages, delayed jobs become eligible together, but worker concurrency, global spacing and hourly quotas spread actual SMTP calls. Redis is the ordering authority only to the extent jobs enter the queue in creation order; retries and worker scheduling can change strict FIFO ordering. Configure concurrency with `WORKER_CONCURRENCY`.

SMTP and PostgreSQL cannot participate in one atomic transaction, so exactly-once delivery is not achievable. The worker atomically claims a row before SMTP. Explicit temporary SMTP rejections are retried with exponential backoff, and explicit permanent rejections become `FAILED`. Missing Ethereal credentials are detected before opening an SMTP connection and are recorded as `FAILED`. If SMTP acceptance is ambiguous (for example, a connection drops during `DATA`) or the process crashes after claiming, the row becomes `UNKNOWN` and is not automatically resent. This favors avoiding duplicates; an `UNKNOWN` message may in fact not have reached the recipient and needs operator reconciliation. A crash after SMTP acceptance but before persisting `SENT` therefore has a duplicate-suppression outcome rather than an automatic retry. Future scheduled jobs stay in PostgreSQL outbox and Redis across process restarts; the dispatcher republishes only unpublished outbox rows using deterministic job IDs.

## OAuth and notifications

Google OAuth uses Passport, server-side sessions, HttpOnly/SameSite cookies, CSRF state handled by OAuth state, and tenant-scoped queries. For local development the default session store is Express MemoryStore; use a production shared session store and HTTPS secure cookies before deployment. The demo's OAuth credentials are configuration-dependent.

Slack setup: create a Slack app, set callback URL `http://localhost:4000/auth/slack/callback`, provide `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`, and grant `chat:write`, `im:write`, and `users:read` bot scopes. The OAuth callback uses a session-bound random state and encrypts the bot token at rest with AES-256-GCM and `TOKEN_ENCRYPTION_KEY`. When the hourly limit is hit, a Redis NX key deduplicates one DM alert per sender/hour. A missing/revoked grant logs a sanitized failure and does not fail email processing. Alerts are posted through Slack `conversations.open` and `chat.postMessage`; a short Redis reservation is released when the API call fails, and a successful alert is deduplicated for that sender/hour. Disconnect removes stored authorization. Reconnect via the dashboard.

## API

All `/api/*` endpoints except `/health` require Google login and the session cookie.

- `GET /health` — process liveness.
- `GET /api/me` — current user profile.
- `GET, POST /api/senders` — list or add sender `{email,name?}`.
- `POST /api/emails` — schedule batch; response includes accepted and invalid counts.
- `GET /api/emails?status=SENT&page=1&limit=25&q=...` (also supports `UNKNOWN` and `ATTENTION`, where attention includes processing, failed and unknown records) — tenant-scoped email listing/search.
- `GET /api/slack/status`, `DELETE /api/slack` — connection state and disconnect.
- `POST /api/search/reindex` — reindex the user's rows.
- `GET /admin/queues` — Bull Board restricted to emails listed in `QUEUE_ADMIN_EMAILS` (comma-separated).

Example schedule body: `{"senderId":"sender-id","recipients":["person@example.com"],"subject":"Hello","body":"<p>Hello</p>","startAt":"2030-01-01T12:00:00.000Z","spacingMs":1000}`.

## Tests and verification

Final audit verification performed locally on 2026-11-15:

- `npm run db:generate` - passed; generated Prisma client for the `UNKNOWN` status.
- `npm run db:migrate` - passed; applied `20261115140000_unknown_delivery_state` to local PostgreSQL.
- `npm test` - passed: 11 API tests and 2 web tests; 5 service-backed API tests are skipped by default.
- `RUN_INTEGRATION_TESTS=1` service-backed integration - passed 6 tests against local PostgreSQL and Redis database 15, covering auth boundary (including Vite fallback port 5174 CORS), outbox publication/recovery, concurrent quota and global spacing, retry idempotency, and safe delayed-job deferral without losing its lock.
- `npm run build` - passed API TypeScript compilation and Vite production build.
- `git diff --check` - passed.


Google/Slack OAuth and real Slack DMs, Ethereal SMTP, and the full authenticated schedule-to-send flow remain configuration-dependent and were not verified because external credentials were not supplied. Slack API request behavior is unit-tested with a mocked HTTP client; it does not verify an actual Slack workspace grant. Search indexing failure isolation is tested, but live Elasticsearch query/reindex was not exercised in this audit. The supplied Figma page was inaccessible to the viewer, so the dashboard is a reasoned implementation and is not claimed as a visual match.

## Feature checklist


- Implemented: tenant-owned email/sender records, multi-recipient scheduling, outbox recovery, delayed BullMQ jobs, retries, distributed spacing/hourly controls, visible unknown-delivery handling, Google login route, Slack OAuth/token encryption/alert path, Elasticsearch indexing/search fallback, allowlisted queue UI, CSV/text parsing, pagination and responsive dashboard.
- Tested in this audit: API/web unit suite, API/PostgreSQL/Redis integration suite, Prisma generation/migration and production build as listed above.
- Configuration-dependent: Google login, Slack authorization and notifications, Ethereal SMTP, Elasticsearch indexing, Docker startup.
- Assumptions/trade-offs: the optional hourly limit in a scheduling request updates the selected sender's limit for future jobs too; it is not an isolated campaign quota. Sender records are created by authenticated API. Search is eventual; status transitions after SMTP have the documented ambiguous crash window. Local sessions use MemoryStore.

## Five-minute demo

1. Show Google login and the tenant profile.
2. Add a sender using `POST /api/senders` (use browser devtools or an API client with session cookie).
3. Upload a CSV/text file, show validated recipient count, enter subject/body and choose start time.
4. Schedule and show rows in the Scheduled tab and Bull Board.
5. With Ethereal configured, wait for a due send, open the preview, and show Sent status. Search the recipient/subject.
6. Connect Slack to demonstrate the status control; actual alert fires after the configured sender quota is reached.

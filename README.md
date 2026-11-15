# ReachInbox Email Scheduler

A TypeScript monorepo for scheduling email campaigns. The web app is built with React, Vite, and Tailwind CSS. The API uses Express and Prisma. PostgreSQL is the source of truth; BullMQ and Redis coordinate delayed work and distributed sending limits.

## Requirements

- Node.js 20 or later and npm
- Docker Desktop with enough memory for PostgreSQL, Redis, and Elasticsearch
- Google OAuth credentials for sign-in
- Optional: an Ethereal account for SMTP testing, and Slack app credentials for notifications

## Local setup

### 1. Install dependencies and start infrastructure

Run these commands from the repository root:

```powershell
npm install
docker compose up -d
npm run db:generate
npm run db:migrate
```

Compose starts PostgreSQL on port 5432, Redis on 6379, and Elasticsearch on 9200. Its development database defaults are:

```text
DATABASE_URL=postgresql://scheduler:scheduler@localhost:5432/reachinbox?schema=public
REDIS_URL=redis://localhost:6379
ELASTICSEARCH_URL=http://localhost:9200
```

### 2. Configure the API environment

Create `apps/api/.env`. The API and Prisma workspace commands load environment variables from that file. Add the local service values above and the credentials you want to enable. Example:

```env
NODE_ENV=development
API_PORT=4000
API_URL=http://localhost:4000
WEB_URL=http://localhost:5173
DATABASE_URL=postgresql://scheduler:scheduler@localhost:5432/reachinbox?schema=public
REDIS_URL=redis://localhost:6379
ELASTICSEARCH_URL=http://localhost:9200
SESSION_SECRET=replace-with-at-least-32-random-characters

GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_CALLBACK_URL=http://localhost:4000/auth/google/callback

ETHEREAL_HOST=smtp.ethereal.email
ETHEREAL_PORT=587
ETHEREAL_USER=
ETHEREAL_PASSWORD=

SLACK_CLIENT_ID=
SLACK_CLIENT_SECRET=
SLACK_CALLBACK_URL=http://localhost:4000/auth/slack/callback
TOKEN_ENCRYPTION_KEY=
QUEUE_ADMIN_EMAILS=

WORKER_CONCURRENCY=5
MIN_SEND_INTERVAL_MS=1000
SENDER_HOURLY_LIMIT=100
QUEUE_ATTEMPTS=5
QUEUE_BACKOFF_MS=5000
```

Keep `apps/api/.env` private and out of Git. In development, the API can generate a temporary session secret if `SESSION_SECRET` is omitted, but a stable secret is better when testing OAuth across restarts. Production requires an explicit database URL and session secret. Generate a 32-byte hex token-encryption key with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Set the result as `TOKEN_ENCRYPTION_KEY`; it must be 64 hex characters. The same key is needed to decrypt Slack tokens already stored in PostgreSQL.

### 3. Configure Google OAuth

Create a **Web application** OAuth client in Google Cloud. Add this exact authorized redirect URI:

```text
http://localhost:4000/auth/google/callback
```

Add the client ID and secret to `apps/api/.env`. If Google OAuth consent is in testing mode, add your Google account as a test user. The API redirects back to `WEB_URL` after login. If Vite starts on port 5174, set `WEB_URL=http://localhost:5174` and restart the API.

### 4. Set up Ethereal SMTP

1. Create a test account at [ethereal.email](https://ethereal.email/).
2. Copy the SMTP username and password shown for that account into `ETHEREAL_USER` and `ETHEREAL_PASSWORD` in `apps/api/.env`.
3. Keep `ETHEREAL_HOST=smtp.ethereal.email` and `ETHEREAL_PORT=587`, unless your Ethereal account specifies otherwise.
4. Restart the API after changing environment variables.

Ethereal captures messages for preview; it does **not** deliver them to real inboxes. A `SENT` status means the configured SMTP server accepted the message. The dashboard shows a **Preview** link when Ethereal provides one. To deliver real email, configure a real SMTP provider instead.

### 5. Run the backend and frontend

You can run everything together from the repository root:

```powershell
npm run dev
```

Or run each app in its own terminal:

```powershell
# Terminal 1: Express API, BullMQ worker, and outbox recovery dispatcher
npm run dev:api
```

```powershell
# Terminal 2: React/Vite frontend
npm run dev:web
```

Open the Vite **Local** URL printed in the frontend terminal, usually `http://localhost:5173`. If that port is occupied, Vite may choose 5174. The development API allows both localhost ports; set `WEB_URL` to the chosen port so OAuth returns to the correct frontend.

The API process starts Express and the BullMQ worker together. The worker is not a separate required command in this development setup.

### Useful commands

```powershell
npm run build
npm test
```

The service-backed API integration tests are opt-in. With local PostgreSQL and Redis running:

```powershell
$env:RUN_INTEGRATION_TESTS = "1"
npm --workspace apps/api run test:integration
Remove-Item Env:RUN_INTEGRATION_TESTS
```

## Architecture and scheduling

### Scheduling and persistence

1. The dashboard parses CSV/text recipient files, removes duplicates, validates addresses, and displays the accepted recipient count.
2. `POST /api/emails` validates the request again, checks that the selected sender belongs to the signed-in user, and caps a batch at 1,000 recipients.
3. In one PostgreSQL transaction, the API creates each `Email` row and its corresponding `Outbox` row. Scheduled timestamps are spaced using the requested interval, subject to the server's `MIN_SEND_INTERVAL_MS` floor.
4. The dispatcher publishes outbox rows as BullMQ delayed jobs with deterministic IDs, then records `publishedAt`. It publishes at most 200 rows per pass.
5. The worker claims an email row before contacting SMTP and updates its state and metadata after the SMTP result.

The delayed BullMQ job is the primary scheduler; it is not a cron task. The API runs a short recovery dispatcher at startup and periodically afterward. It selects only unpublished outbox rows, so an API crash after the database transaction but before queue publication can be recovered without recreating every job.

PostgreSQL stores the durable email/outbox records. Redis is configured with AOF persistence for BullMQ jobs. Future jobs survive normal API and worker restarts. If Redis is lost entirely, the published outbox rows are not automatically reconstructed; Redis persistence and backups matter.

### Worker concurrency, spacing, and hourly quotas

- `WORKER_CONCURRENCY` sets the number of jobs a worker can process at once.
- A Redis Lua script uses Redis server time to atomically enforce the per-sender UTC-hour quota and a global minimum interval between send reservations. All workers/instances must use the same Redis for the limits to be global.
- The quota records email IDs, so a retry does not consume the same email's hourly quota twice.
- A spacing- or quota-limited job is moved back to BullMQ's delayed state without consuming a delivery retry. Quota-limited work is scheduled for the next UTC-hour window.
- Slack alerts are deduplicated by sender and hour. API failures release the short-lived alert reservation so a later attempt can notify again.

If 1,000 emails become due together, the dispatcher publishes up to 200 per pass and later passes continue. Worker concurrency controls simultaneous processing; the shared Redis script serializes send reservations and spreads actual SMTP attempts according to spacing and quota. Ordering is best-effort: retries and worker scheduling mean strict FIFO is not guaranteed.

### Delivery states and guarantees

Email states are `SCHEDULED`, `PROCESSING`, `SENT`, `FAILED`, and `UNKNOWN`. Temporary SMTP rejections are retried with exponential backoff; explicit permanent rejections are recorded as failed. If SMTP's acceptance is ambiguous, the worker records `UNKNOWN` and suppresses automatic resend to reduce duplicate risk. An `UNKNOWN` message may not actually have reached the recipient and needs review.

SMTP acceptance and a PostgreSQL update cannot be made atomic, so exactly-once delivery is not guaranteed. A crash after SMTP accepts a message but before the database records `SENT` can leave the record `UNKNOWN`; suppressing an automatic retry avoids a likely duplicate but may require manual reconciliation.

## Features implemented

| Area | Implemented features |
| --- | --- |
| **Backend: scheduling** | Authenticated APIs for senders and multi-recipient email batches; request validation; scheduled timestamps; paginated/searchable email list; status, error, sent time, SMTP message ID, and preview URL. |
| **Backend: persistence** | PostgreSQL/Prisma models for users, senders, emails, and outbox; transactional email/outbox creation; deterministic BullMQ job IDs; recovery of unpublished outbox entries; AOF-configured Redis jobs. |
| **Backend: rate limiting** | Atomic Redis-backed per-sender hourly quotas and global spacing; duplicate quota-reservation protection on retries; delayed rescheduling when limited; deduplicated Slack alert path. |
| **Backend: concurrency and delivery** | Configurable BullMQ worker concurrency; conditional database claim before SMTP; retries with exponential backoff for retryable outcomes; `FAILED`/`UNKNOWN` handling for definite/ambiguous outcomes; graceful shutdown. |
| **Backend: integrations and access** | Google OAuth and server sessions; tenant-scoped email/sender APIs; encrypted Slack OAuth tokens and Slack Web API alerts; Elasticsearch metadata search with PostgreSQL fallback and tenant reindex endpoint; allowlisted Bull Board. |
| **Frontend** | Google login, user profile and logout; Scheduled, Sent, and Needs attention tabs; search and pagination; sender setup; compose form; CSV/text upload and recipient validation; start time, spacing, hourly limit; Slack connect/disconnect state; Ethereal preview links; loading, empty, and error states. |

## Important endpoints

- `GET /health` - process liveness.
- `GET /api/me` - signed-in profile.
- `GET, POST /api/senders` - list or add a sender.
- `POST /api/emails` - schedule a batch.
- `GET /api/emails?status=SENT&page=1&limit=25&q=...` - list/search emails. `UNKNOWN` and `ATTENTION` are also supported; attention includes processing, failed, and unknown records.
- `GET /api/slack/status`, `DELETE /api/slack` - Slack connection state and disconnect.
- `POST /api/search/reindex` - reindex up to 5,000 of the signed-in user's email records.
- `GET /admin/queues` - Bull Board; access is limited to signed-in addresses in `QUEUE_ADMIN_EMAILS`, for example `admin@example.com,second@example.com`.

## Configuration-dependent integrations and limitations

- Google login requires an OAuth Web client and the Google callback URL above.
- Slack requires a Slack app, callback `http://localhost:4000/auth/slack/callback`, bot scopes `chat:write`, `im:write`, and `users:read`, and the encryption key.
- Ethereal SMTP is test-only and does not deliver to real inboxes.
- Elasticsearch is an optional search index; PostgreSQL remains authoritative. The reindex endpoint processes up to 5,000 rows per request.
- Local sessions use Express MemoryStore; production needs a shared session store and HTTPS secure cookies.
- OAuth, real Slack workspace notifications, and real-provider SMTP require credentials and are not verified by unit tests alone.
- The supplied Figma page was inaccessible during implementation, so a visual match is not claimed.

# MailQueue

## MailQueue — Asynchronous Email Scheduling & Delivery Engine

Reliable email scheduling, powered by asynchronous job processing.

MailQueue is a portfolio project demonstrating scheduled email delivery with a React dashboard, a TypeScript API, persistent delayed jobs, and a separate worker. PostgreSQL is the source of truth for users, senders, email status, and scheduling records. Redis and BullMQ coordinate delivery work and shared send limits.

## Features

- Schedule email batches to validated recipients parsed from CSV or text files.
- Review scheduled, sent, failed, and ambiguous deliveries in a searchable dashboard.
- Persist email and outbox records in one PostgreSQL transaction before queue publication.
- Recover unpublished outbox rows after an API or worker restart.
- Use BullMQ delayed jobs with deterministic IDs, retries, and exponential backoff.
- Coordinate worker concurrency, sender hourly quotas, and global send spacing with atomic Redis operations.
- Sign in with Google and keep user sessions in Redis.
- Connect Slack through OAuth and send deduplicated rate-limit notifications; OAuth tokens are encrypted at rest.
- Search an Elasticsearch index with PostgreSQL fallback and a tenant-scoped reindex endpoint.
- Monitor the BullMQ queue through an authenticated, allowlisted Bull Board.
- Send through Ethereal SMTP for testing and open its message preview links.

Ethereal is a capture-and-preview SMTP service. A `SENT` record means SMTP accepted the test message; it does not mean a real inbox received it.

## Technology

- **Frontend:** React, TypeScript, Vite, Tailwind CSS
- **API and worker:** Node.js, Express, TypeScript
- **Queue:** BullMQ and Redis-compatible Render Key Value
- **Database:** PostgreSQL and Prisma ORM
- **Email:** Nodemailer and Ethereal SMTP
- **Search:** Elasticsearch
- **Authentication and alerts:** Google OAuth 2.0 and Slack OAuth/Web API
- **Operations:** Docker Compose, Bull Board, Vitest

## Architecture

```mermaid
flowchart LR
  Browser[React dashboard] -->|HTTPS, session cookie| API[Express API]
  API --> DB[(PostgreSQL)]
  API --> Redis[(Redis / BullMQ)]
  Redis --> Worker[BullMQ worker]
  Worker --> SMTP[Ethereal SMTP]
  API --> ES[(Elasticsearch)]
  Worker --> ES
  Worker --> Slack[Slack Web API]
```

The API owns authentication, tenant-scoped routes, scheduling transactions, search, and queue administration. The worker consumes due jobs, reserves send capacity, sends email, and records delivery results. Both processes use the same PostgreSQL and Redis services.

### Scheduling and delivery flow

1. The frontend parses recipient files, validates addresses, removes duplicates, and shows the accepted recipient count.
2. `POST /api/emails` validates the batch and verifies the sender belongs to the signed-in user.
3. A PostgreSQL transaction writes each email and its matching outbox row.
4. The dispatcher publishes unpublished outbox entries as delayed BullMQ jobs using deterministic IDs, then marks them published.
5. The worker claims an eligible email, reserves its Redis send slot, sends it through SMTP, and updates the PostgreSQL status and message metadata.

### Persistence and recovery

PostgreSQL is authoritative. Email and outbox rows are committed together, so a database record cannot be created without its recovery record. API and worker startup first run `prisma migrate deploy`; only after migration success do their entry points start outbox recovery. The recovery process reads only unpublished rows, and deterministic BullMQ IDs avoid duplicate queue entries if publication succeeded before the database marker was written.

Redis stores delayed jobs, rate-limit state, and sessions. Use Redis persistence in any environment where scheduled jobs must survive Redis restarts. The application does not rebuild every published job on startup.

### Rate limits and concurrency

`WORKER_CONCURRENCY` limits active jobs per worker process. An atomic Redis script reserves a per-sender UTC-hour quota and a global minimum send interval, so workers sharing the same Redis coordinate. Retries for the same email do not consume quota twice. Quota-limited jobs are delayed until the next sending window; Slack alerts are deduplicated by sender and hour.

If a large batch becomes due at once, jobs stay in Redis while configured concurrency limits active work. Global reservations pace sends. Ordering is best effort rather than strict FIFO, so a large due batch can take time to drain.

### Delivery guarantee

SMTP acceptance and a PostgreSQL update cannot be made atomic. If SMTP accepts a message and the worker crashes before recording `SENT`, delivery may be ambiguous. MailQueue records unresolved outcomes as `UNKNOWN` and suppresses automatic resend where possible. This reduces duplicates but can require manual review; exactly-once email delivery is not guaranteed.

### Database model

Prisma models users, senders, emails, and the transactional outbox. The checked-in migration history is under `apps/api/prisma/migrations`. Production uses `npm run db:migrate`, which delegates to `prisma migrate deploy` and applies pending checked-in migrations without resetting the database.

## Local setup

### Requirements

- Node.js 20 or later and npm
- Docker Desktop running
- Google OAuth credentials to use sign-in
- Optional Ethereal and Slack credentials for those integrations

### Start the application

Run from the repository root in PowerShell:

```powershell
npm ci
docker compose up -d
if (-not (Test-Path apps/api/.env)) { Copy-Item .env.example apps/api/.env }
npm run db:generate
npm run db:migrate
npm run dev
```

`npm run dev` starts the API, worker, and Vite frontend. Open the frontend URL printed by Vite, usually `http://localhost:5173`. If Vite chooses port 5174, set `WEB_URL` in `apps/api/.env` to that exact origin and restart the API.

Run one component separately if needed:

```powershell
npm run dev:api
npm run dev:worker
npm run dev:web
```

Docker Compose pins its project name to `outbox` to preserve the existing Compose volume names if the repository folder is renamed. The local PostgreSQL database also retains its existing `reachinbox` name. These are compatibility identifiers, not product branding; changing them can make Docker create new empty volumes or point at a different database. Keep existing Redis session and BullMQ queue names for the same reason.

### Environment configuration

`.env.example` contains safe local placeholders. Copy it only when `apps/api/.env` does not already exist; never overwrite real credentials. Prisma commands and the API load `apps/api/.env` locally. Render and Vercel use their dashboard environment settings.

| Variable | Used by | Purpose |
| --- | --- | --- |
| `NODE_ENV`, `PORT`, `API_PORT` | API and worker / API | Production mode; Render injects `PORT`, while `API_PORT` is the local fallback. |
| `API_URL`, `WEB_URL`, `VITE_API_URL` | API / API / Vercel frontend | API base reference, exact allowed frontend origin and OAuth return origin, frontend build-time API origin. |
| `DATABASE_URL` | API, worker, migrations | PostgreSQL connection. On Render use the same internal database URL for API and worker. |
| `REDIS_URL` | API and worker | Redis-compatible queue and session connection. Prefer the Render internal URL for services in the same region. |
| `ELASTICSEARCH_URL`, `ELASTICSEARCH_API_KEY` | API and worker | Search endpoint and optional authentication key. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | API | Google OAuth Web client and exact API callback URL. |
| `SESSION_SECRET` | API and worker process config | Stable private session secret; production requires it. |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_CALLBACK_URL` | API | Slack OAuth application and exact callback URL. |
| `TOKEN_ENCRYPTION_KEY` | API and worker | 32 random bytes encoded as 64 hex characters for Slack token encryption. Keep the same key on both services. |
| `ETHEREAL_HOST`, `ETHEREAL_PORT`, `ETHEREAL_USER`, `ETHEREAL_PASSWORD` | Worker | Ethereal SMTP endpoint and credentials. Host and port have defaults; username and password are needed to send. |
| `WORKER_CONCURRENCY`, `MIN_SEND_INTERVAL_MS`, `SENDER_HOURLY_LIMIT` | Worker / API and worker / worker | Concurrency, global spacing, and fallback sender quota. |
| `QUEUE_ATTEMPTS`, `QUEUE_BACKOFF_MS` | API and worker | Retry count and base exponential backoff. Keep them aligned. |
| `QUEUE_ADMIN_EMAILS` | API | Comma-separated Google account emails allowed to view Bull Board. |

`VITE_API_URL` is public and compiled into the browser bundle. Never put credentials or secrets in it. Generate `SESSION_SECRET` and `TOKEN_ENCRYPTION_KEY` with cryptographically secure random values; use different values and keep them private.

## OAuth and integrations

### Google

Create a Google OAuth **Web application** client. Set the API environment values, and register the exact redirect URI:

```text
https://<api-domain>/auth/google/callback
```

The login requests `profile` and `email`. If the consent screen is in testing mode, add the intended Google account as a test user.

### Slack

Set the redirect URL to `https://<api-domain>/auth/slack/callback`. Grant bot scopes `chat:write`, `im:write`, and `users:read`, install the app to the workspace, then configure the Slack client credentials and `TOKEN_ENCRYPTION_KEY` on Render. The server stores Slack bot tokens encrypted in PostgreSQL.

### Ethereal SMTP

Create an account at [ethereal.email](https://ethereal.email/) and copy its SMTP username/password to the worker environment. Ethereal captures test messages for preview; use a real mail provider if recipients must receive production email.

### Elasticsearch

Set `ELASTICSEARCH_URL` and, when required by the host, `ELASTICSEARCH_API_KEY`. PostgreSQL remains authoritative. Indexing failures do not stop delivery; list search falls back to PostgreSQL. `POST /api/search/reindex` reindexes up to 5,000 records for the authenticated tenant per request.

## Deployment

### Vercel frontend

Import the repository as a Vercel project with:

| Setting | Value |
| --- | --- |
| Root directory | `.` |
| Framework preset | Other |
| Install command | `npm ci` |
| Build command | `npm run build --workspace apps/web` |
| Output directory | `apps/web/dist` |

Set `VITE_API_URL` to the API's HTTPS origin. No rewrite is required for the current single-page route. After changing this variable, redeploy so Vite rebuilds the frontend.

For cookie-based sessions, use frontend and API custom domains under the same registrable domain, such as `app.example.com` and `api.example.com`. The API uses credentialed CORS and secure `SameSite=Lax` cookies. Set Render `WEB_URL` to the exact frontend origin and configure the OAuth callback URLs using the API domain.

### Render API and worker

Create a Render PostgreSQL database, persistent Key Value instance, API Web Service, and Background Worker. Keep API, worker, PostgreSQL, and Key Value in the same region. Configure identical `DATABASE_URL` and `REDIS_URL` values on API and worker.

For both API and worker, use root directory `.` and build command:

```sh
npm ci --include=dev && npm run db:generate && npm run build --workspace apps/api
```

API service:

```text
Start command: npm --workspace apps/api run start
Health check:  /health
Pre-deploy:    npm run db:migrate
```

Worker service:

```text
Start command: npm --workspace apps/api run start:worker
Health check:  none
```

Both start scripts run `npm run db:migrate` before application startup and fail if migrations fail. The API pre-deploy migration is also useful on plans that support it. The worker does not accept HTTP traffic. Set `DATABASE_URL` at build and runtime; Prisma reads it from `apps/api/prisma.config.ts`.

Use persistent PostgreSQL and Redis-compatible storage for data and delayed jobs you need to retain. Free Render databases have expiration/retention limits, and non-persistent Key Value can lose queue data. Elasticsearch may be a separate managed deployment or another compatible persistent service.

## API reference

All `/api` routes require the Google session unless stated otherwise.

| Method and path | Description |
| --- | --- |
| `GET /health` | Liveness response. |
| `GET /auth/google` | Begin Google sign-in. |
| `GET /auth/google/callback` | Google OAuth callback. |
| `POST /auth/logout` | Destroy the current session. |
| `GET /api/me` | Current user profile. |
| `GET /api/senders` | List the signed-in user's senders. |
| `POST /api/senders` | Add or update a sender. |
| `POST /api/emails` | Schedule a batch of emails. |
| `GET /api/emails?status=SENT&page=1&limit=25&q=...` | Search and paginate email records. |
| `GET /auth/slack` | Begin Slack OAuth for the signed-in user. |
| `GET /auth/slack/callback` | Slack OAuth callback. |
| `GET /api/slack/status` | Slack connection status. |
| `DELETE /api/slack` | Disconnect Slack. |
| `POST /api/search/reindex` | Reindex up to 5,000 tenant records. |
| `GET /admin/queues` | Bull Board; requires an authenticated allowlisted email. |

Example schedule request:

```json
{
  "senderId": "sender-id-from-api",
  "recipients": ["person@example.com"],
  "subject": "Hello",
  "body": "<p>Queued for delivery.</p>",
  "startAt": "2030-01-01T12:00:00.000Z",
  "spacingMs": 1000,
  "hourlyLimit": 100
}
```

The API responds with accepted/invalid counts and created records. Sender IDs must belong to the authenticated user; recipient batches are capped at 1,000.

## Verification

```powershell
npm test
npm run build
```

The API integration suite is opt-in and requires PostgreSQL and Redis:

```powershell
$env:RUN_INTEGRATION_TESTS = "1"
npm --workspace apps/api run test:integration
Remove-Item Env:RUN_INTEGRATION_TESTS
```

Validate Docker Compose syntax with `docker compose config --quiet`. Apply committed database migrations with `npm run db:migrate`; this is not a database reset command.

## Compatibility and remaining configuration

Some existing names are intentionally retained for compatibility: PostgreSQL's local database name `reachinbox`, the Docker Compose project name `outbox`, the Redis session prefix `reachinbox:session:`, and BullMQ queue `outbound-email`. The Prisma `Outbox` model/table and related migration names describe the transactional outbox pattern, not product branding. Renaming persistent identifiers would require a coordinated data/queue migration, so this project does not do that as part of a visual rebrand.

The Git remote still points to the existing repository URL. Rename the repository to `mailqueue` in GitHub and update the local `origin` URL manually if desired. Update Render/Vercel project names, Google OAuth redirect URIs, and Slack redirect URLs only if you change the deployed domains; this repository does not alter external settings or deployment URLs.

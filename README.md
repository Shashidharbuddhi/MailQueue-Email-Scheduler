# ReachInbox Email Scheduler

React/Vite dashboard and Express API for scheduling email batches. PostgreSQL is authoritative for users, senders, email state, and the transactional outbox. BullMQ uses Redis for delayed jobs and distributed send limits. A separate worker sends through Nodemailer/Ethereal. Elasticsearch is a rebuildable search index.

## Deploy frontend to Vercel and backend to Render

This repository is a monorepo. Deploy the web UI as a Vercel static site; run the API and BullMQ worker as two independent Render services. Do not deploy the worker to Vercel: it must stay alive to consume Redis jobs.

### Before you start

1. Push this repository to GitHub and import the existing repo (`Shashidharbuddhi/Outbox-Labs---Email-Scheduler`) into Vercel and Render. Use branch `main` unless you intentionally deploy another branch.
2. Choose one Render region for the API, worker, PostgreSQL, and Key Value. Keep these services in the same region so they can use private service URLs.
3. Create persistent Render PostgreSQL and paid Render Key Value with **Journal + Snapshot** persistence. Free Postgres expires after 30 days; free Key Value data can disappear on restart, so neither is suitable for durable scheduled jobs. Render documents these free-tier limitations and paid Key Value persistence [here](https://render.com/docs/free) and [here](https://render.com/docs/key-value).
4. Create or select an Elasticsearch deployment compatible with Elasticsearch 8.15. The app supports an endpoint plus an optional API key. Elastic Cloud is the simplest managed option; a self-hosted Elasticsearch service needs persistent storage and is operationally heavier. Do not point the app at an ephemeral container filesystem.
5. Create a Google OAuth Web client, a Slack app (if notifications are needed), and an Ethereal test account. These provider setup steps are below.

### Vercel: frontend project

In **Vercel → Add New → Project**, import the repository above. Set:

| Setting | Value |
| --- | --- |
| Root Directory | `.` (repository root; do not set `apps/web`, because npm workspaces and the lockfile live at the root) |
| Framework Preset | `Other` |
| Install Command | `npm ci` |
| Build Command | `npm run build --workspace apps/web` |
| Output Directory | `apps/web/dist` |
| Development Command | leave blank |

Vercel serves the Vite build from the configured output directory. The project has no client-side routes beyond `/`, so no rewrite is required. Vercel documents root-relative output directories and custom build commands in its [build configuration guide](https://vercel.com/docs/builds/configure-a-build).

Set this **Production** environment variable before deploying (also add it for Preview if previews should talk to the same API):

| Name | Value | Exposure |
| --- | --- | --- |
| `VITE_API_URL` | `https://<your-api-service>.onrender.com` or your API custom domain, with no trailing slash | Public browser URL; not a secret |

The frontend uses `VITE_API_URL` and falls back to localhost only for local development. Never put OAuth client secrets, SMTP credentials, session secrets, Slack tokens, or database/Redis credentials in Vercel frontend variables: Vite embeds `VITE_*` values in the browser bundle.

Deploy once to obtain the Vercel URL. For reliable cookie-based OAuth, configure custom domains under the **same registrable domain**, for example `app.example.com` on Vercel and `api.example.com` on Render. The API uses secure `SameSite=Lax` session cookies and credentialed CORS; default `vercel.app` and `onrender.com` hosts are different sites and browser third-party-cookie policies can block sessions. Set the exact frontend origin in `WEB_URL`, and the exact API base URL in Vercel `VITE_API_URL`.

### Render: PostgreSQL and Key Value

Create these first using **New → PostgreSQL** and **New → Key Value**. Choose a paid persistent Key Value plan and Journal + Snapshot persistence for durable delayed jobs. Keep all services in the same region and use their **internal** connection URLs. Render Key Value supports `redis://` internal URLs and `rediss://` external TLS URLs; prefer the internal URL for services on Render [documentation](https://render.com/docs/key-value). Do not enable external database/Redis access unless you need it.

Copy the PostgreSQL **Internal Database URL** and the Key Value **Internal URL** from their dashboards into the environment variables below. These values are service-specific and cannot be known before provisioning. Never paste them into Git.

### Render: API Web Service

Create **New → Web Service**, connect the repository, then use:

| Setting | Value |
| --- | --- |
| Root Directory | `.` |
| Runtime | Node |
| Region | Same as PostgreSQL and Key Value |
| Build Command | `npm ci --include=dev && npm run db:generate && npm run build --workspace apps/api` |
| Pre-Deploy Command | `npm run db:migrate` (paid Render web service; applies checked-in Prisma migrations before each deploy) |
| Start Command | `npm --workspace apps/api run start` |
| Health Check Path | `/health` |

Render injects `PORT`; the API now listens on that value. Set `DATABASE_URL` at build and runtime because Prisma generation/migration reads the configured datasource. Keep the exact same production PostgreSQL URL (database and schema) on API and worker. The API pre-deploy command applies migrations before the new API starts. The `start` and `start:worker` package scripts also run `npm run db:migrate` and stop if it fails; only after migration success do their entry points begin outbox recovery. Render pre-deploy commands are available for paid web services, private services, and workers; for a plan without pre-deploy, the start-script migration gate still runs. See [Render deploy commands](https://render.com/docs/deploys).

### Render: BullMQ Background Worker

Create **New → Background Worker** from the same repo and branch. Use the same Root Directory, Node runtime, region, and build command as the API. Including dev dependencies ensures the TypeScript and Prisma CLI tools are installed even when `NODE_ENV=production`. Set **Start Command** to:

```sh
npm --workspace apps/api run start:worker
```

Do not set a health-check path. The worker does not listen for HTTP requests. It has a separate entry point and is the only process that consumes jobs. Its start script runs the same pending-migration command before starting worker/outbox recovery. Render's API and worker must have the same `DATABASE_URL`. The API also runs a bounded transactional-outbox recovery dispatcher, so committed but unpublished emails are recovered even if the API or worker restarted. Both recovery dispatchers can run concurrently safely because outbox records are unpublished-only and BullMQ job IDs are deterministic.

### Render: Elasticsearch

Use an Elasticsearch 8-compatible managed deployment or host a private Elasticsearch service with a persistent disk and adequate memory. Set its HTTPS endpoint in `ELASTICSEARCH_URL` and, when authentication is enabled, its base64/API key in `ELASTICSEARCH_API_KEY`. Give both API and worker access. If Elasticsearch is temporarily unavailable, indexing is best-effort and email delivery continues; list search falls back to PostgreSQL. PostgreSQL remains authoritative, and the authenticated `POST /api/search/reindex` endpoint rebuilds up to 5,000 of the current user's rows per request.

### Environment variable placement

Copy `.env.example` for local development only. Configure production values in Render's **Environment** page (use an Environment Group shared by API and worker where practical) and Vercel's project environment settings. The table lists every application setting used by this repository:

| Variable | Service | Public/secret | Production value/source |
| --- | --- | --- | --- |
| `VITE_API_URL` | Vercel build | Public | API's HTTPS custom domain or Render URL; replace localhost |
| `NODE_ENV` | Render API, worker | Non-secret | `production` |
| `PORT` | Render API | Render-managed | Render injects it; do not set manually |
| `API_PORT` | Local API | Non-secret | Local fallback, default `4000`; Render uses `PORT` |
| `API_URL` | Render API | Non-secret | Informational base URL currently not read by runtime code; use API URL for reference only |
| `WEB_URL` | Render API | Public origin | Exact frontend origin, e.g. `https://app.example.com`; must match CORS and post-OAuth redirect |
| `DATABASE_URL` | Render API, worker, build/migration | Secret | Render PostgreSQL internal URL. Add `?schema=public` only if needed; use internal networking |
| `REDIS_URL` | Render API, worker | Secret/connection string | Render Key Value internal URL, usually `redis://...`; use `rediss://...` only for external TLS access |
| `ELASTICSEARCH_URL` | Render API, worker | Private endpoint | Elasticsearch HTTPS endpoint from provider |
| `ELASTICSEARCH_API_KEY` | Render API, worker | Secret | Optional Elasticsearch API key; leave unset only if endpoint needs no auth |
| `GOOGLE_CLIENT_ID` | Render API | Public identifier | Google Cloud OAuth Web client ID |
| `GOOGLE_CLIENT_SECRET` | Render API | Secret | Google Cloud OAuth Web client secret |
| `GOOGLE_CALLBACK_URL` | Render API + Google Console | Public URL | `https://<api-domain>/auth/google/callback` |
| `SESSION_SECRET` | Render API | Secret | Random stable string, at least 32 chars; do not rotate without invalidating existing sessions |
| `SLACK_CLIENT_ID` | Render API | Public identifier | Slack app Basic Information → App Credentials |
| `SLACK_CLIENT_SECRET` | Render API | Secret | Slack app Basic Information → App Credentials |
| `SLACK_CALLBACK_URL` | Render API + Slack app | Public URL | `https://<api-domain>/auth/slack/callback` |
| `TOKEN_ENCRYPTION_KEY` | Render API, worker | Secret | 32 random bytes as 64 hex chars; same key on both services; preserve it or stored tokens cannot be decrypted |
| `ETHEREAL_HOST` | Render worker | Non-secret | `smtp.ethereal.email` unless account says otherwise |
| `ETHEREAL_PORT` | Render worker | Non-secret | Ethereal SMTP port, normally `587` |
| `ETHEREAL_USER` | Render worker | Secret | SMTP username from Ethereal account |
| `ETHEREAL_PASSWORD` | Render worker | Secret | SMTP password from Ethereal account |
| `WORKER_CONCURRENCY` | Render worker | Non-secret | Jobs processed concurrently by this worker, e.g. `5` |
| `MIN_SEND_INTERVAL_MS` | Render API, worker | Non-secret | Minimum global spacing in milliseconds; configure identically on both services (e.g. `1000`) |
| `SENDER_HOURLY_LIMIT` | Render API, worker | Non-secret | Default per-sender hourly quota, e.g. `100` |
| `QUEUE_ATTEMPTS` | Render API, worker | Non-secret | BullMQ retry count; same value on both, e.g. `5` |
| `QUEUE_BACKOFF_MS` | Render API, worker | Non-secret | Base exponential retry delay in ms; same value on both, e.g. `5000` |
| `QUEUE_ADMIN_EMAILS` | Render API | Private configuration | Comma-separated Google account email allowlist for `/admin/queues` |

Generate secrets locally, without putting them in command history shared with anyone:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Use one generated value for `TOKEN_ENCRYPTION_KEY`; for `SESSION_SECRET`, use a different random secret of at least 32 characters. Do not print or commit real `.env` files.

### Google OAuth provider setup

In Google Cloud Console, create an OAuth Client ID of type **Web application**. Add this exact **Authorized redirect URI**:

```text
https://<api-domain>/auth/google/callback
```

Set the matching client ID, secret, and callback in Render. Add the frontend origin as an **Authorized JavaScript origin** if required by the consent/client setup (this server-side Passport flow itself redirects through the API; the critical value is the callback URI). Add test users if the consent screen remains in testing. OAuth is configuration-dependent and cannot complete until the provider values and domain are set.

### Slack OAuth provider setup

In Slack API → Your Apps → OAuth & Permissions:

1. Add redirect URL `https://<api-domain>/auth/slack/callback` exactly.
2. Add bot token scopes `chat:write`, `im:write`, and `users:read`.
3. Install/reinstall the app to the workspace after changing scopes, then provide the app client ID and secret in Render.
4. Set the same 64-character `TOKEN_ENCRYPTION_KEY` on API and worker. The API handles OAuth/state validation and stores the AES-256-GCM-encrypted bot token in PostgreSQL; the worker decrypts it only to send a real Slack DM. Do not manually copy bot tokens into frontend settings.

The OAuth callback and messaging calls have not been verified against your real Slack workspace; they require your app installation, workspace authorization, and deployed HTTPS callback.

### Ethereal SMTP setup

Create a test account at [Ethereal](https://ethereal.email/), then set `ETHEREAL_USER` and `ETHEREAL_PASSWORD` on the Render worker (the API does not send mail). Keep host `smtp.ethereal.email` and port `587` unless Ethereal shows different settings. An SMTP `SENT` status means Ethereal accepted the test message; it does **not** mean a real recipient inbox received mail. The dashboard's preview link opens the captured message. For actual production delivery, a real SMTP provider must replace/configure the SMTP transport. Ethereal is intentionally retained for testing.

## Local development

Requires Node 20+, npm, and Docker Desktop running. From the repo root in PowerShell:

```powershell
npm ci
docker compose up -d
Copy-Item .env.example apps/api/.env # only if apps/api/.env does not already exist
npm run db:generate
npm run db:migrate
npm run dev
```

`npm run dev` starts the API, separate worker, and Vite frontend. Open the Vite URL shown in the terminal. Set `WEB_URL` in `apps/api/.env` to that exact port (5173 or 5174). Do not overwrite an existing `.env` with real credentials.

Individual commands: `npm run dev:api`, `npm run dev:worker`, `npm run dev:web`. Verification: `npm test`, `npm run build`. Service-backed integration tests need local PostgreSQL and Redis:

```powershell
$env:RUN_INTEGRATION_TESTS = "1"
npm --workspace apps/api run test:integration
Remove-Item Env:RUN_INTEGRATION_TESTS
```

## Architecture and delivery behavior

- The API validates a batch and creates email records plus outbox entries in one PostgreSQL transaction. It publishes delayed BullMQ jobs with deterministic IDs. The API and worker periodically publish only unpublished outbox entries; a crash between DB commit and queue publication is recovered without rebuilding every scheduled job.
- BullMQ delayed jobs and Redis persistence hold future work. The worker is a long-running Render Background Worker. Use persistent Render Key Value because non-persistent Redis can lose scheduled jobs. Keep PostgreSQL and Redis URLs private and both processes connected to the same instances.
- Worker concurrency is per worker process. A Redis Lua operation atomically reserves both per-sender hourly quota and the global inter-send interval, so multiple worker processes sharing Redis coordinate. A retry for the same email ID does not consume quota a second time. A quota-limited job is delayed to the next UTC-hour window instead of failed; alert dedupe keys are scoped to sender/hour.
- On 1,000+ simultaneously due jobs, BullMQ holds the backlog in Redis; configured concurrency bounds active processing and the global reservation serializes spacing. That is throughput-safe but can yield a long queue, and FIFO ordering is best effort rather than strict.
- SMTP acceptance and PostgreSQL state updates cannot be atomic. A worker crash after SMTP accepts but before `SENT` persistence can cause ambiguity. The system marks unresolved outcomes `UNKNOWN` and suppresses automatic resend where possible; this reduces duplicate risk but can require manual reconciliation. Exactly-once delivery is not promised.
- Elasticsearch is an eventually consistent, rebuildable index. Search falls back to PostgreSQL on index failure. Search/index failure does not block sending.
- Bull Board is at `/admin/queues`, requires a Google-authenticated session, and additionally checks `QUEUE_ADMIN_EMAILS`.

## Features

| Area | Implemented |
| --- | --- |
| Backend scheduler | Multi-recipient scheduling, sender ownership checks, pagination/search, delivery state and error metadata, deterministic BullMQ jobs, transactional outbox recovery |
| Persistence/reliability | PostgreSQL/Prisma, Redis delayed queue, restart recovery for unpublished outbox rows, graceful API/worker shutdown, retries/backoff, conservative `UNKNOWN` state |
| Rate limits/concurrency | Configurable worker concurrency, global Redis-backed spacing, atomic sender hourly quota, deferred jobs, retry quota dedupe, deduplicated Slack alerting |
| Backend integrations | Google OAuth, Redis-backed sessions, encrypted Slack OAuth token storage and real Slack Web API sends, Ethereal SMTP, Elasticsearch search/reindex, allowlisted Bull Board |
| Frontend | Google login, profile/logout, dashboard tabs, email compose, CSV/text recipient parsing and validation, sender setup, schedule settings, search/pagination, Slack connection controls, loading/empty/error states |

## Endpoints

- `GET /health` - liveness.
- `GET /auth/google`, `GET /auth/google/callback` - Google login.
- `GET /api/me`, `POST /auth/logout` - session profile/logout.
- `GET, POST /api/senders` - senders for current user.
- `POST /api/emails` - create a scheduled batch.
- `GET /api/emails?status=SENT&page=1&limit=25&q=...` - user-scoped list/search.
- `GET /auth/slack`, `GET /auth/slack/callback`, `GET /api/slack/status`, `DELETE /api/slack` - Slack OAuth and status/disconnect.
- `POST /api/search/reindex` - reindex up to 5,000 current-user records.
- `GET /admin/queues` - authenticated and email-allowlisted Bull Board.

## Known deployment limits / checklist

- **Implemented in this repo:** independent API and worker start commands; platform `PORT`; Redis-backed sessions; optional authenticated Elasticsearch; deployment environment template; outbox recovery in both processes.
- **Needs your configuration:** create Render/Vercel projects and persistent data services; add domains/environment variables; create Google/Slack/Ethereal credentials; configure OAuth redirect allowlists; add Render SMTP egress allowance/provider as needed.
- **Not verified here:** live Vercel/Render deployments, provider OAuth callbacks, real Slack workspace DMs, remote Elasticsearch auth, and Ethereal delivery from Render. No cloud services were created by this change.
- **Data loss constraints:** Render free PostgreSQL expires after 30 days, and free Key Value has no persistence. Use paid durable services for any scheduled jobs/data you need to retain. Paid Render Key Value supports persistence; use Journal + Snapshot.
- **SMTP caveat:** Ethereal is a preview/test service, not a real delivery provider.
- The supplied request text ended after “Do not remove Ethereal”; this guide keeps Ethereal and documents its testing role.

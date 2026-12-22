# Tomato Live — Food Delivery Dispatch & Live Tracking Backend

A production-style, concurrency-safe backend for food delivery order management, signed payment webhooks, real-time Redis GEO rider tracking, asynchronous BullMQ dispatch with 30-second offer expiry, Server-Sent Events (SSE) live tracking, and grounded AI customer support.

## Features

- **JWT Authentication & RBAC**: `CUSTOMER`, `RESTAURANT`, `RIDER`, and `ADMIN` roles with `bcryptjs` password hashing and strict resource ownership checks (`ADMIN` public self-registration is disabled).
- **Idempotent Order Lifecycle**: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (plus `CANCELLED`), with PostgreSQL-backed `Idempotency-Key` deduplication (`@@unique([customerId, key])`), `Decimal(10, 2)` monetary precision, and strict payment-before-accept enforcement.
- **Signed Payment Webhooks**: HMAC-SHA256 verification over `<timestamp>.<rawBody>` using `crypto.timingSafeEqual`, replay timestamp window validation, and transactional `WebhookEvent` / `Payment` deduplication.
- **Real-Time Rider Location (Redis GEO)**: 5-second location pings stored in `riders:geo` and `rider:loc:<id>` with 60-second automatic offline detection and minimal PostgreSQL writes.
- **Asynchronous Dispatch Engine (BullMQ)**: Background worker finds nearest eligible riders via `FOR UPDATE SKIP LOCKED`, creates 30-second `DeliveryOffer` records, expires unaccepted offers, recovers capacity-conflicted offers via a `DispatchOutbox` table, and enforces atomic single-assignment and capacity limits.
- **Live Customer Tracking (SSE)**: `GET /api/orders/:id/track` streams real-time rider coordinates, order status, Haversine ETA, `Last-Event-ID` replay, and 15-second heartbeats over a shared Redis Pub/Sub gateway.
- **Grounded AI Support**: `POST /api/support/ask` queries live PostgreSQL and Redis state (status, rider location, timeline, ETA, delay classification) with a deterministic grounded fallback; `POST /api/support/chat` provides allowlisted tool-calling when an external Gemini/OpenAI API key is configured.
- **OpenAPI / Swagger UI**: Interactive API documentation served at `/docs`.

## Technology Stack

- **Runtime & Framework**: Node.js `>= 20` (JavaScript ES Modules only), Express.js
- **Database & ORM**: PostgreSQL, Prisma ORM
- **Queue & Geo/PubSub**: Redis (or Memurai on Windows), BullMQ, `ioredis`
- **Security & Validation**: `jsonwebtoken`, `bcryptjs`, `zod`, `helmet`, `cors`, `express-rate-limit`
- **Testing**: Jest, Supertest

## Prerequisites

- **Node.js**: `>= 20` (required for native `fetch` and `AbortSignal.timeout`)
- **PostgreSQL**: Local PostgreSQL (e.g., PostgreSQL 18) or managed PostgreSQL
- **Redis**: Local Redis (WSL2 `redis-server` or Windows-compatible **Memurai**) or managed Redis with `maxmemory-policy noeviction` for BullMQ

## Local Setup (Windows)

### 1. Database Setup (PostgreSQL)

Create a dedicated development database and application user in `psql`:

```sql
CREATE USER <db_user> WITH PASSWORD '<your_password>';
CREATE DATABASE tomato_live_dev OWNER <db_user>;
```

If your password contains special characters (such as `@`, `#`, `:`, `/`, `%`), URL-encode them in `DATABASE_URL` (e.g., `@` → `%40`).

### 2. Redis Setup (Memurai / WSL2)

Redis is required for Redis GEO rider tracking, Pub/Sub SSE streaming, and BullMQ dispatch queues.

- **Windows (Memurai)**: Install Memurai Developer and ensure the service is running on port `6379`.
- **WSL2 (Ubuntu)**: `sudo apt install redis-server && sudo service redis-server start`

Verify Redis is reachable on port `6379`:

```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 6379 -InformationLevel Quiet
```

### 3. Installation & Prisma Migrations

Migrations in `prisma/migrations/` are version-controlled. Use `prisma migrate deploy` (not `db push` or `migrate reset`) to apply existing migrations safely:

```powershell
npm install
Copy-Item .env.example .env
# Edit .env with your DATABASE_URL, REDIS_URL, and JWT_SECRET
npx prisma generate
npx prisma migrate deploy
```

## Environment Variables

See `.env.example` for the template. All configuration is validated at startup by `src/config/env.js`:

| Variable | Description | Default |
|---|---|---|
| `NODE_ENV` | `development`, `test`, or `production` | `development` |
| `PORT` | HTTP server port (`1–65535`) | `3000` |
| `CORS_ORIGIN` | Allowed CORS origins (`*` or comma-separated) | `*` |
| `LOG_LEVEL` | Pino log level (`fatal`–`silent`) | `info` |
| `DATABASE_URL` | PostgreSQL connection URL (`postgresql://...`) | Required |
| `REDIS_URL` | Redis connection URL (`redis://...` or `rediss://...`) | `redis://localhost:6379` |
| `JWT_SECRET` | Secret for signing JWT tokens (min 16 non-whitespace chars) | Required |
| `JWT_EXPIRES_IN` | JWT expiration duration | `7d` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 webhook secret (`whsec_aiopen_r2_test` for eval) | Required |
| `WEBHOOK_TOLERANCE_SECONDS` | Max webhook timestamp age (`1–86400`) | `300` |
| `OFFER_TTL_SECONDS` | Delivery offer expiration window (`5–3600`) | `30` |
| `RIDER_OFFLINE_SECONDS` | Silence threshold before rider is offline (`10–3600`) | `60` |
| `DISPATCH_SEARCH_RADIUS_KM` | Radius for Redis `GEOSEARCH` (`<= 200`) | `10` |
| `AVERAGE_RIDER_SPEED_KMH` | Average speed for Haversine ETA (`<= 200`) | `25` |
| `ENABLE_EVAL_ENDPOINTS` | Enable `POST /api/eval/actors` (`"true"` or `"false"`) | `false` |
| `AI_PROVIDER` | `fallback`, `gemini`, or `openai` | `fallback` |
| `AI_MODEL` | Optional external model override | `""` |
| `AI_TIMEOUT_MS` | External AI request timeout in ms (`500–60000`) | `8000` |
| `GEMINI_API_KEY` | Optional Gemini API key | `""` |
| `OPENAI_API_KEY` | Optional OpenAI API key | `""` |

## Running Locally

Start the API server and the background dispatch worker in separate terminals:

```powershell
# Terminal 1: API server
npm start

# Terminal 2: BullMQ dispatch worker
npm run worker
```

Health endpoints:
- `GET http://localhost:3000/health/live` — Process liveness (`200`)
- `GET http://localhost:3000/health` — Database & Redis readiness (`200` when both are up, `503` when degraded)

## API Documentation

- **Swagger UI**: `http://localhost:3000/docs` (served from `openapi.yaml`).
- **Documented in Swagger**: `/health`, `/api/auth/register`, `/api/auth/login`, `/api/orders`, `/api/orders/{id}`, `/api/orders/{id}/status`, `/api/orders/{id}/track-token`, `/api/orders/{id}/track`, `/api/riders/{id}/location`, `/api/riders/{id}/offers`, `/api/riders/{id}/offers/{offerId}/accept`, `/api/payments/webhook`, `/api/support/ask`, `/api/support/chat`, `/api/eval/actors`.
- **Additional Implemented Express Routes (not listed in `openapi.yaml`)**:
  - `GET /health/live`
  - `GET /api/auth/me`
  - `GET /api/restaurants`, `GET /api/restaurants/:id`, `POST /api/restaurants/:id/menu`
  - `POST /api/riders/:id/offers/:offerId/reject`

## Testing & Simulation

```powershell
# Unit tests (mocked DB/Redis; no external services required)
npm run test:unit

# Integration tests (requires PostgreSQL test DB & Redis)
npm run test:integration

# Concurrency & dispatch tests (requires PostgreSQL test DB & Redis)
npm run test:concurrency

# All Jest suites
npm test

# 100-rider, 300-order concurrent dispatch simulator (requires tomato_live_test & Redis)
npm run simulate:dispatch
# Keep simulator records after run (cleanup runs by default):
node scripts/simulator.js --no-cleanup
```

## Deployment (Render)

A `render.yaml` Blueprint is included and defines a zero-cost challenge demonstration deployment:
- **`tomato-live-api`**: Single Render Free Web Service (`plan: free`, `buildCommand: npm ci && npx prisma generate`, `startCommand: npx prisma migrate deploy && npm start`, `healthCheckPath: /health`) with the embedded BullMQ dispatch worker enabled via `EMBEDDED_WORKER=true`.
- **PostgreSQL (Neon)**: External managed PostgreSQL configured via `DATABASE_URL` (`sync: false` in `render.yaml`).
- **Redis (Upstash)**: External managed Redis over TLS configured via `REDIS_URL` (`sync: false` in `render.yaml`).

> **Note**: The Render Free Web Service may sleep during periods of inactivity and is intended for challenge demonstration rather than guaranteed always-on production operation.

**Live Links**:
- **GitHub**: https://github.com/BT24CSE119/TOMATO_LIVE
- **Live API**: https://tomato-live-api-imin.onrender.com
- **Swagger**: https://tomato-live-api-imin.onrender.com/docs/
- **Health**: https://tomato-live-api-imin.onrender.com/health

## Implemented vs Incomplete Features

- **Implemented & Verified Locally**:
  - JWT authentication & RBAC, idempotent `POST /api/orders`, order lifecycle state machine & `OrderEvent` history, HMAC-SHA256 `POST /api/payments/webhook` with `WebhookEvent` replay protection, Redis GEO rider tracking & 60s offline detection, BullMQ async dispatch with `FOR UPDATE SKIP LOCKED` & `DispatchOutbox` recovery, SSE live tracking (`Last-Event-ID` replay, shared Pub/Sub gateway, Haversine ETA), grounded AI support (`POST /api/support/ask` deterministic fallback + `POST /api/support/chat` tool-calling adapter), `POST /api/eval/actors`, Swagger `/docs`, Jest unit/integration/concurrency suites, and `scripts/simulator.js`.
- **Deployed on Render (Read-Only Smoke Checked)**:
  - Deployed to `tomato-live-api` on Render Free with Neon PostgreSQL, Upstash Redis, and `EMBEDDED_WORKER=true`. Read-only checks confirmed `GET /health/live`, `GET /health`, `GET /docs/`, and `GET /api/restaurants` return HTTP `200`.
- **Not Verified Live**:
  - **Production E2E Flows**: Full mutating end-to-end order, payment, dispatch, and SSE flows have not been executed against the live Render deployment.
  - **External LLM Connectivity**: `POST /api/support/chat` with live Gemini/OpenAI API keys has not been verified against external endpoints (tested with mocked `fetch` responses; `POST /api/support/ask` works without external LLM keys via deterministic fallback).

## AI Usage Log

- Built modular monolith codebase, Prisma schema & migrations, Redis GEO & BullMQ dispatch worker, `DispatchOutbox` recovery, SSE tracking, grounded support tools, OpenAPI spec, test suites, and documentation with AI engineering assistance.

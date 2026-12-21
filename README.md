# Tomato Live — Food Delivery Dispatch & Live Tracking Backend

A production-style, concurrency-safe backend for food delivery order management, signed payment webhooks, real-time Redis GEO rider tracking, asynchronous BullMQ dispatch with 30-second offer expiry, Server-Sent Events (SSE) live tracking, and grounded AI customer support.

## Features

- **JWT Authentication & RBAC**: `CUSTOMER`, `RESTAURANT`, `RIDER`, and `ADMIN` roles with `bcryptjs` password hashing and strict resource ownership checks.
- **Idempotent Order Lifecycle**: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (plus `CANCELLED`), with PostgreSQL-backed `Idempotency-Key` deduplication and strict payment-before-accept enforcement.
- **Signed Payment Webhooks**: HMAC-SHA256 verification over `<timestamp>.<rawBody>` using `crypto.timingSafeEqual`, replay timestamp window validation, and transactional `PaymentEvent` deduplication.
- **Real-Time Rider Location (Redis GEO)**: 5-second location pings stored in `riders:geo` and `rider:loc:<id>` with 60-second automatic offline detection and minimal PostgreSQL writes.
- **Asynchronous Dispatch Engine (BullMQ)**: Background worker finds nearest eligible riders, creates 30-second `DeliveryOffer` records, expires unaccepted offers, and enforces atomic single-assignment and capacity limits via PostgreSQL conditional `UPDATE ... RETURNING`.
- **Live Customer Tracking (SSE)**: `GET /api/orders/:id/track` streams real-time rider coordinates, order status, ETA, and 15-second heartbeats over Redis Pub/Sub.
- **Grounded AI Support**: `POST /api/support/ask` queries live PostgreSQL and Redis state (status, rider location, timeline, ETA, delay classification) before answering via Gemini/OpenAI or a deterministic grounded fallback.
- **OpenAPI / Swagger UI**: Interactive API documentation served at `/docs`.

## Technology Stack

- **Runtime & Framework**: Node.js (ES Modules), Express.js (JavaScript only)
- **Database & ORM**: PostgreSQL, Prisma ORM
- **Queue & Geo/PubSub**: Redis, BullMQ, `ioredis`
- **Security & Validation**: `jsonwebtoken`, `bcryptjs`, `zod`, `helmet`, `cors`, `express-rate-limit`
- **Testing**: Jest, Supertest

## Installation

```bash
npm install
cp .env.example .env
npx prisma generate
npx prisma db push
```

## Environment Variables

See `.env.example` for all supported variables:

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | Required |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `JWT_SECRET` | Secret for signing JWT access tokens (min 16 chars) | Required |
| `JWT_EXPIRES_IN` | JWT expiration | `7d` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 webhook secret | `whsec_aiopen_r2_test` |
| `WEBHOOK_TOLERANCE_SECONDS` | Max webhook timestamp age | `300` |
| `OFFER_TTL_SECONDS` | Delivery offer expiration window | `30` |
| `RIDER_OFFLINE_SECONDS` | Silence threshold before rider is offline | `60` |
| `DISPATCH_SEARCH_RADIUS_KM` | Radius for Redis GEOSEARCH | `10` |
| `ENABLE_EVAL_ENDPOINTS` | Enable `POST /api/eval/actors` | `false` |
| `CORS_ORIGIN` | Allowed CORS origins (`*` or comma-separated) | `*` |
| `AI_PROVIDER` | `fallback`, `gemini`, or `openai` | `fallback` |
| `GEMINI_API_KEY` | Optional Gemini API key | `""` |
| `OPENAI_API_KEY` | Optional OpenAI API key | `""` |

## Running Locally

Start the API server and the background dispatch worker in separate terminals:

```bash
# Terminal 1: API server
npm start

# Terminal 2: BullMQ dispatch worker
npm run worker
```

Open Swagger docs at `http://localhost:3000/docs` and health check at `http://localhost:3000/health`.

## Testing & Simulation

```bash
# Unit tests (no DB/Redis required)
npm run test:unit

# Integration tests (requires PostgreSQL & Redis)
npm run test:integration

# Concurrency & dispatch tests (requires PostgreSQL & Redis)
npm run test:concurrency

# All tests
npm test

# 100-rider, 300-order concurrent dispatch simulator
npm run simulate:dispatch
# Optional cleanup of simulator records:
node scripts/simulator.js --cleanup
```

## Deployment (Render)

A `render.yaml` Blueprint is included with:
- `tomato-live-api` (Web service running `npm start`, health check `/health`)
- `tomato-live-worker` (Background worker running `npm run worker`)
- `tomato-live-db` (Managed PostgreSQL)
- `tomato-live-redis` (Managed Redis with `noeviction` policy for BullMQ)

## Implemented vs Incomplete Features

- **Implemented**: Auth/RBAC, Order lifecycle & idempotency, HMAC-SHA256 payment webhook & replay protection, Redis GEO rider tracking & 60s offline detection, BullMQ async dispatch & 30s offer expiry, atomic offer acceptance & capacity enforcement, SSE live tracking & ETA, grounded AI support & delay classification, eval hooks, Swagger `/docs`, Jest unit/integration/concurrency suites, and `scripts/simulator.js`.
- **Requires Live Infra**: Integration/concurrency suites, simulator, and Render deployment require active PostgreSQL and Redis instances.

## AI Usage Log

- Built modular monolith codebase, Prisma schema, Redis GEO & BullMQ dispatch worker, SSE tracking, grounded support tools, OpenAPI spec, test suites, and documentation with AI engineering assistance.

# Tomato Live — Architecture & Engineering Design

## System Architecture

```mermaid
flowchart LR
    C[Customer / Restaurant / Rider] --> API[Express API Server]
    API --> PG[(PostgreSQL / Prisma)]
    API --> R[(Redis: GEO + Hash + Pub/Sub)]
    API -->|Enqueue on READY| Q[(BullMQ Queue)]
    Q --> W[Dispatch Worker Process]
    W --> PG
    W --> R
    R -->|Pub/Sub order:updates| SSE[SSE /api/orders/:id/track]
    SSE --> C
```

## Module Responsibilities

- **`src/modules/auth`**: Registration, login, `bcryptjs` hashing, JWT issuance, and RBAC (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`).
- **`src/modules/orders`**: Order creation with PostgreSQL `Idempotency-Key` records, state machine validation (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`), payment-before-accept guard, and BullMQ dispatch enqueueing.
- **`src/modules/payments`**: Raw-body HMAC-SHA256 webhook verification (`X-Signature: t=...,v1=...`), timestamp tolerance, `PaymentEvent` replay protection, and transactional `paymentStatus` updates.
- **`src/modules/riders`**: 5-second location ingestion into Redis `GEOADD riders:geo` and `rider:loc:<id>` TTL hash, 60-second offline detection, offer listing, and atomic offer acceptance.
- **`src/modules/dispatch` & `src/workers/dispatch.worker.js`**: Asynchronous `dispatch-order` and `expire-offer` BullMQ job handlers.
- **`src/modules/tracking`**: SSE endpoint subscribing to `order:updates:<orderId>` via Redis Pub/Sub with Haversine ETA calculation and 15-second heartbeats.
- **`src/modules/support`**: Grounded support tools (`getOrderStatus`, `getRiderLocation`, `getOrderTimeline`, `calculateOrderETA`, `classifyDeliveryDelay`) backing LLM or deterministic responses.
- **`src/modules/eval`**: `POST /api/eval/actors` gated by `ENABLE_EVAL_ENDPOINTS=true`.

## Concurrency Protection

1. **Single Order Assignment**: `UPDATE orders SET rider_id = $1, assigned_at = NOW() WHERE id = $2 AND rider_id IS NULL AND status = 'READY'` inside a PostgreSQL transaction guarantees at most one rider can ever claim an order.
2. **Rider Capacity Enforcement**: `UPDATE riders SET active_order_count = active_order_count + 1 WHERE id = $1 AND active_order_count < capacity AND is_available = true` atomically reserves capacity; if 0 rows match, the transaction rolls back.
3. **Offer Expiry & Late Acceptance**: `UPDATE delivery_offers SET status = 'ACCEPTED' WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > NOW()` rejects expired or already-claimed offers even under simultaneous requests.
4. **Duplicate Job & Webhook Safety**: Deterministic BullMQ `jobId` (`dispatch-<orderId>`, `expire-<offerId>`) prevents duplicate queue jobs, while `PaymentEvent.eventId` (`@unique`) and `IdempotencyRecord.key` (`@unique`) prevent duplicate processing.

## Key Technical Trade-Offs

- **Redis Hash + TTL vs PostgreSQL for 5s Pings**: Writing 5-second pings from hundreds of riders to PostgreSQL would create unnecessary row lock churn. Keeping live coordinates in Redis GEO + Hash (`EXPIRE 60s`) makes nearest-rider queries sub-millisecond while automatically marking silent riders offline.
- **Modular Monolith + Separate Worker**: Keeps shared domain services and Prisma models simple to maintain while isolating CPU/IO-intensive BullMQ dispatch retries from HTTP request latency.
- **Grounded Deterministic Fallback for AI Support**: Ensures `/api/support/ask` always returns accurate, database-backed answers even without external LLM API keys or during provider outages.

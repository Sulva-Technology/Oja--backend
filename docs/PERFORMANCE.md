# Performance baseline

Measured with `autocannon -c 20 -d 8` against a single API process (Node, production build) with Postgres 16 on the same
container, 3 seeded workers. These are floor numbers from a small sandbox, not a capacity promise: re-measure on your
real infrastructure and data volume before launch (`npx autocannon -c 50 -d 30 "$API/api/v1/workers?limit=20"`).

| Endpoint | Throughput | p50 | p99 |
|---|---|---|---|
| `GET /workers?limit=20` (public search, joins categories) | ~1,000 req/s | 19 ms | 33 ms |
| `GET /health` (no DB) | ~4,000 req/s (~3,000 with the Postgres limiter in the path) | 4 ms | 14 ms |

Notes
- The Postgres rate limiter costs one atomic upsert per request; at ~3k req/s it is not the bottleneck. If you outgrow
  it, swap `PrismaThrottlerStorage` for a Redis store (see OPERATOR-ACTIONS §6).
- Scale out by running more API replicas behind a load balancer: all state (sessions, rate limits, escrow) is in Postgres.
- Not yet measured: authenticated booking/payment flows under load, search with 100k+ workers (add a trigram/geo index
  when the dataset grows), WebSocket fan-out. Do those before a marketing push.

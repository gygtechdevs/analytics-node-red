# node-red-analytics

Analytics service for the Node-RED platform. It consumes the Redis stream `analytics:events` through
its own consumer group (`analytics-ingest`) and stores events in its own Postgres database
(`node_red_analytics`). This slice covers ingestion only; read endpoints and costs arrive in later slices.

## Layout

Hexagonal, same as the sibling services:

- `src/domain` envelope parsing and repository ports
- `src/application` ports, stream consumer, event handlers, ingest use case
- `src/infrastructure` Redis streams, Postgres repositories, migration runner, env
- `migrations` plain SQL, applied in file order by `npm run migrate:up`

## Event envelope

Stream fields: `type`, `schemaVersion`, `eventId`, `payload` (JSON).

- No `type` means a legacy `message.routed` v1 entry.
- Idempotency key is `eventId ?? stream entry id`; replays insert nothing.
- Unknown type, unsupported `schemaVersion` or an invalid payload goes to `analytics:events:dlq:analytics`
  (raw fields plus `_originalId` and `_reason`) and is acked. Database errors leave the entry pending for
  redelivery; after 50 deliveries it is dead-lettered.

## Configuration

| Variable | Notes |
|---|---|
| `REDIS_URL` | required, `rediss://` enables TLS |
| `INTERNAL_SECRET` | required, guards `/internal/*` |
| `AUTH_JWT_SECRET` | required, HS256 secret verifying the JWT on `/analytics/*` (same value as intents/gateway) |
| `PORT` | default 4004 |
| `ANALYTICS_GROUP_START_ID` | stream id the group is created at (default `0`; production uses the id at cutover time T0) |
| `PGHOST` `PGPORT` `PGDATABASE` `PGUSER` `PGPASSWORD` | standard Postgres variables |
| `PG_SSL` | `true` for TLS |

## Endpoints

- `GET /health` public liveness.
- `GET /internal/ingest/status` (header `X-Internal-Secret`) group lag, pending and last delivered id.
- `GET /costs/summary|daily|by-category?from=&to=` Meta message costs in USD (any valid JWT). Costs are
  computed at read time from `wa_status_events` and the versioned `wa_rates`; utility/authentication are
  list-rate estimates, and messages without pricing or without a matching rate are counted as `unknown`
  (never 0).
- `GET /costs/by-model?from=&to=` Bedrock model costs (any valid JWT): `{currency, basis, usageRecorded, totalUsd,
  unknownCalls, models:[{modelId, purpose, calls, failedCalls, unknownCalls, inputTokens, outputTokens, usd}]}`.
  Fed by `model.usage` events from the intents service (`model_usage_events`, migration 003) and priced at read
  time from the versioned, append-only `bedrock_prices` (migration 005: verified us-east-1 on-demand seed from the
  AWS Price List, effective 2026-11-01; later changes ship as a newer import). `usd` is `null` (unknown, never 0)
  when no price is in force or Bedrock reported no token counts. `usageRecorded:false` with an empty list means no
  usage events in the window (e.g. `SEMANTIC_ENABLED=false`), not an error. `/costs/summary` carries the same block
  as `models` and `/costs/daily` adds `modelUsd`/`modelUnknown`. Failed Bedrock calls are counted, not billed.
  Events are only produced when the intents service runs with `ANALYTICS_USAGE_EVENTS_ENABLED=true`; do not enable
  it before the gateway forwarder type filter is deployed (otherwise `model.usage` entries reach the old forwarder).
- `POST /costs/rate-cards?effectiveFrom=YYYY-MM-DD&currency=USD` (ADMIN, body = the XLSX or CSV file,
  max 2 MB, optional `X-File-Name`) imports a Meta "List rates" file: 201 `{importId, rows, sha256}`, 409 for
  the same file + effective date, 422 for an unrecognised layout. `GET /costs/rate-cards` (ADMIN) lists imports.
  The parser is built from a description of Meta's layout and tested on synthetic fixtures only: validate it
  against the real file before relying on the figures. Corrections to `country_market` ship as a new migration.

## Scripts

```
npm test                 vitest, fakes only (no Redis or Postgres needed)
npm run typecheck
npm run build
npm run migrate:up       apply pending migrations
npm run migrate:status
npm run backfill:intents one-off copy of intents message_events (occurred_at < T0); DRY RUN unless --apply
npm run parity:counts    per-day count comparison intents vs analytics (zero tolerance, read-only)
```

Cutover tools: both read `INTENTS_DATABASE_URL` / `ANALYTICS_DATABASE_URL` from the environment (never the command line),
open intents read-only, refuse identical databases and are idempotent (`source_id = intents:<uuid>`, `ON CONFLICT DO NOTHING`).
Operator steps: `node-red-infra-cdk/docs/runbooks/analytics-service-rollout.md`, section 10.

Set `TEST_DATABASE_URL` to a disposable Postgres to also run `test/e2e/pgMessageEvents.test.ts`
(the CI workflow does).

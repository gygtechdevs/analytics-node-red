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

### Medios, anonymous traffic and answered messages

`message.routed` v1 takes three optional fields (migration 008):

- `sourceKey`: stable source of the message. The medio is resolved at read time by `(channel, sourceKey)`: renames
  and tag changes apply to past events too, a new medio claims the events already stored with its key, and a deleted
  one leaves them unassigned. Events without a key (all rows before this change) are unassigned.
- `anonymous`: the caller sent no user id. Each such event is its own session, is left out of unique/recurrent users
  and of the average duration, and still counts as an interaction.
- `replyKey`: reply delivery is tracked for this message. It is answered iff a `message.reply` v1 event
  (`{replyKey, occurredAt}`) with the same key arrived, in any order. Events sharing a `replyKey` are retries of one
  inbound message and are stored as one row (latest attempt). Events without it keep the outcome-based rule.

Rollout: deploy this service (and run migration 008) before enabling `ANALYTICS_REPLY_EVENTS_ENABLED` in the gateway.
An older consumer dead-letters `message.reply` as an unknown type.

### End-of-session feedback

`session.feedback` v1 (migration 009):

```json
{ "feedbackKey": "<64 hex>", "channel": "whatsapp", "sourceKey": "<source>", "conversationId": "<64 hex>",
  "rating": "positive", "anchorAt": "<ISO>", "occurredAt": "<ISO>" }
```

Idempotent by `feedbackKey` (the first event with a key wins). `anchorAt` is an instant after the last message of the
rated session; `occurredAt` is when the user answered. At read time the rating belongs to the session of the latest
non-anonymous message with the same `(channel, sourceKey, conversationId)` at or before `anchorAt` and less than 24
hours older. If several ratings land on one session, the latest answer counts.

- `GET /analytics/sessions` and `/analytics/interactions` take `feedback=positive|negative|none`. It selects sessions by
  their rating; on interactions it selects the interactions that belong to those sessions.
- Every row of `/analytics/interactions` carries `feedback: {sessions, positive, positivePct, negative, negativePct,
  none, nonePct}`. These are computed over the **sessions that started** on the row's UTC day, channel and medio (a
  rating is per session), so `positive + negative + none = sessions` and they are not proportions of `interactions`.
- Medios carry `feedbackEnabled` (default `false`). The opt-in is published to Redis as `analytics:feedback:sources`
  (on startup, on every medio change and every 30 s, TTL 10 min) for the gateway to read.

Rollout: deploy this service (and run migration 009) before enabling `ANALYTICS_FEEDBACK_ENABLED` in the gateway. An
older consumer dead-letters `session.feedback` as an unknown type.

### Advisor handoff events

`handoff.*` v1 (migration 012). One handoff episode is identified by `handoffId`. All events are stored append only and
assembled at read time, so they may arrive in any order. Idempotent by `eventId`; messages also by `messageKey`.

| type | payload (`?` = optional) |
|---|---|
| `handoff.requested` | `handoffId, occurredAt, channel, sourceKey?, conversationId, derivationId?, groupId, intent?, tags?` |
| `handoff.rejected` | `requestId, occurredAt, channel, sourceKey?, conversationId, reason: out_of_hours\|unavailable` |
| `handoff.assigned` | `handoffId, occurredAt, groupId?, advisorKey, mode: manual\|auto` |
| `handoff.first_response` | `handoffId, occurredAt, advisorKey` |
| `handoff.transferred` | `handoffId, newHandoffId, occurredAt, groupId` |
| `handoff.closed` | `handoffId, occurredAt, resolution: finished\\|live_unavailable` |
| `handoff.expired` | `handoffId, occurredAt, reason?: live_unavailable` (omit for a queue timeout, never null) |
| `handoff.message` | `messageKey, occurredAt, channel, sourceKey?, conversationId, sender: client\|advisor` |

Validation (a failure dead-letters the entry):

- Ids (`handoffId`, `newHandoffId`, `requestId`, `groupId`, `advisorKey`): `[A-Za-z0-9_.:-]`, 1-128 chars. `messageKey`
  is the same without `.`, so a raw WhatsApp message id (which encodes a phone number) is refused.
- `occurredAt`: ISO-8601 instant with a timezone. `conversationId`: 64-char lowercase hex. `channel`: as in
  `message.routed`. `intent`: up to 120 chars. `tags`: up to 10 strings of 1-40 chars.
- An unusable `sourceKey` or `derivationId` is dropped, not dead-lettered. Unknown fields are ignored.

No phone numbers, names, message content or free-text reasons are accepted or stored.

Rollout: deploy this service (and run migration 012) before the gateway and the back publish `handoff.*`.

### Handoff metrics

- `GET /analytics/sessions` rows carry `transferredSessions` (sessions with at least one accepted advisor request) and
  `transferredRate` (`transferredSessions / sessions`, 0-1, 4 decimals). Transfers and rejections do not count.
- Messages exchanged with an advisor keep a session going (they count towards its duration) but never open one and are
  never interactions. A request or message without `sourceKey` takes the one of the conversation's latest bot message.
- `GET /analytics/handoffs?from=&to=&channel=&medio=&condicion=` (any valid JWT):

```jsonc
{
  "totals": {
    "requested": 2,
    "rejected": { "total": 2, "out_of_hours": 1, "unavailable": 1 },
    "assigned": 2, "firstResponded": 1, "closed": 1, "expired": 1, "transfers": 1,
    "waitingToAssign": { "p50": 90, "p90": 114 },   // seconds, null without samples
    "firstResponse": { "p50": 30, "p90": 30 },
    "handlingTime": { "p50": 450, "p90": 570 },
    "advisorMessages": 2, "clientMessages": 1, "recontact24h": 1,
    "liveUnavailable": { "closed": 0, "expired": 0 }
  },
  "byIntent": [{ "intent": "reclamo", "requested": 1, "assigned": 2, "closed": 1, "expired": 0, "transfers": 1 }],
  "byGroup": [{ "groupId": "sales", "requested": 1, "transfersIn": 1, "assigned": 1, "closed": 1, "expired": 1,
                "waitingToAssign": { "p50": 120, "p90": 120 } }],
  "byHour": [{ "hour": 0, "requested": 0, "rejected": 0 }]  // always 24 entries, America/Argentina/Buenos_Aires
}
```

  - The range (UTC days) selects requests by their `occurredAt`, and their episodes keep every later event, including
    transfers. Rejections and messages are selected by their own `occurredAt`.
  - `requested` and `rejected` count customer requests; everything else counts episodes, transfers included.
  - `waitingToAssign`: request or transfer to assignment. `firstResponse`: assignment to first response.
    `handlingTime`: assignment to close or transfer.
  - `liveUnavailable`: episodes cut short because Live was unavailable, while in service (`closed`) or queued
    (`expired`). They are not in `closed`, `expired`, `handlingTime` or `recontact24h`, nor in the breakdowns' `closed`
    and `expired`.
  - `recontact24h`: closed episodes whose conversation requested an advisor again (accepted or rejected) within 24 hours.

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
- `GET /analytics/sessions|interactions?from=&to=&channel=&medio=&condicion=` (any valid JWT). `medio` is a medio id
  or `unassigned`; `condicion` is one tag of a medio.
- `GET /analytics/handoffs` advisor handoff metrics (any valid JWT), see Handoff metrics.
- `GET|POST /analytics/medios`, `PUT|DELETE /analytics/medios/:id` (ADMIN). Body:
  `{name, channel: "whatsapp"|"web", sourceKey, tags?: string[]}`. `sourceKey` is the `phone_number_id` of one of our
  WhatsApp business numbers, or the `widgetId` a web client sends. 409 when the name or `(channel, sourceKey)` is taken.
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

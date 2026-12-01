# Website analytics relay

In Vercel configure these server environment variables for Production and redeploy:

```env
ANALYTICS_BACKEND_URL=https://your-backend.example/api/analytics/events
ANALYTICS_BACKEND_TOKEN=your-separate-server-secret
```

The URL is the full HTTPS ingestion endpoint, not a Redis address. Both variables
must be set together. The browser continues to POST to `/api/stats` on the website.
The server forwards only validated fields with `Authorization: Bearer <token>`.
Redirects are rejected and delivery has a five-second timeout. Relay mode never
also writes to the website's local storage. With both variables empty, the original
local analytics mode remains enabled. Configure relay variables only on Vercel,
not on the receiving VPS application (to avoid forwarding loops).

Receiver contract:

```json
{
  "event_id": "12345678-1234-1234-1234-123456789012",
  "anonId": "w_abc123def4",
  "type": "calc",
  "calcType": "gpa",
  "platform": "web"
}
```

`type` is `visit` or `calc`. Visits omit `calcType`. Calculation types are
`total`, `gpa`, `cumulative`, `attendance`, `target`, `tracker`. The VPS exposes
`POST /api/analytics/events` (`api/analytics/events.js`, routed by `server.js`),
which authenticates `Authorization: Bearer <ANALYTICS_INGEST_TOKEN>` and executes
a single Redis Lua `EVAL` script to atomically deduplicate `event_id` (7-day TTL)
and record the visit/calculation in Redis before returning `200`. Duplicate
`event_id` submissions return `200` (`{ "ok": true, "duplicate": true }`) without
double-counting. If Redis is unavailable, it returns `503`.

On the VPS, set `ANALYTICS_INGEST_TOKEN` in `.env` (same value as Vercel's
`ANALYTICS_BACKEND_TOKEN`) and leave `ANALYTICS_BACKEND_URL` /
`ANALYTICS_BACKEND_TOKEN` unset. Publish the container's port `3000` on localhost
via `docker-compose.override.yml` (e.g. `127.0.0.1:3010:3000`) and proxy it behind
an HTTPS reverse proxy (Caddy, Nginx, or Cloudflare Tunnel).

New browser events include an ID. Repeated submissions of the same payload retain
that ID. Older clients without an ID receive a generated ID at the relay; separate
requests from those clients cannot be deduplicated reliably. There are no automatic
retries or durable delivery queue yet. Beacon acceptance is not confirmation that
the VPS stored the event. Delivery failures return 502 instead of fake success.

`anonId` identifies browser storage, not a physical person or Telegram account.
No audience linking, historical migration, or metric calculation changes are made
by this relay.

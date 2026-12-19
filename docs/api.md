# API overview

The full contract is [openapi.json](openapi.json) (OpenAPI 3.1, 62 operations), also served at
`GET /api/v1/openapi.json`. It is generated from the route table by `npm run openapi`, and a test
fails if the file or the router drift apart. `/api/...` is kept as an alias of `/api/v1/...`.

## Conventions

| Topic | Rule |
|---|---|
| Sign-in | `POST /session {"user":"ravi"}` sets an `HttpOnly; SameSite=Strict` cookie. Sessions slide: each request moves the idle expiry (`EG_SESSION_TTL_MIN`, default 480). |
| CSRF | Every non-GET request needs `X-EG-CSRF: 1`, which a cross-site form can't send. |
| Versions | Changes need `If-Match: <version>`. Missing: `428 if_match_required`. Stale: `412 version_conflict` with the current copy in the body. |
| Retries | Work-order actions take `Idempotency-Key`. A retry with the same body replays the first answer (`Idempotent-Replayed: true`); the same key with another body is refused. |
| Errors | `application/problem+json` with `type`, `title`, `status`, `detail`, `error` (the code) and `requestId`. The code is stable and has a translated message in the UI. |
| Paging | `GET /sites/{site}/orders?limit=50` returns `{items, nextCursor}`; pass `cursor=` for the next page. The cursor is a signed keyset position, so pages never repeat or skip a row, and a tampered cursor is `400 bad_cursor`. |
| Rate limits | Sign-in and ingest are limited per client per minute; over the limit is `429` with `Retry-After`. |
| Modules | `GET /features` lists modules. A module switched off with `EG_DISABLE_FEATURES` answers `503 module_unavailable`. |
| Site privacy | A site you don't belong to answers `404`, so its existence isn't revealed. |

## Main routes

| Area | Routes |
|---|---|
| Session | `POST/DELETE /session`, `GET /me`, `GET /users` |
| Assets | `GET/POST /sites/{site}/assets`, `PATCH /sites/{site}/assets/{id}`, `POST .../archive` |
| Templates | `POST /templates/compile`, `GET/POST /sites/{site}/templates` |
| Work orders | `GET/POST /sites/{site}/orders`, `GET .../orders/{id}`, `POST .../orders/{id}/{assign,unassign,start,submit,approve,reopen,cancel}` |
| Drafts | `GET/PUT/DELETE .../orders/{id}/draft`, `POST .../draft/merge-preview` |
| Scheduling | `POST /sites/{site}/slots/preview`, `GET /sites/{site}/calendar`, `GET /sites/{site}/technicians` |
| Planner | `GET/POST /sites/{site}/plans`, `PUT .../plans/{id}` (new version), `POST .../plans/{id}/preview`, `POST /sites/{site}/planner/run` |
| Telemetry | `POST /ingest` (bearer source token), `GET /sites/{site}/channels`, `GET .../channels/{id}/series`, `GET/POST /sites/{site}/simulator`, `GET /sites/{site}/coverage` |
| Alerts | `GET/POST /sites/{site}/rules`, `PUT .../rules/{id}`, `GET /sites/{site}/alerts`, `POST .../alerts/{key}/ack`, `POST .../alerts/{key}/review` |
| Reports | `GET /sites/{site}/report`, `report.csv`, `trend`; `GET/POST /sites/{site}/exports`, `GET .../exports/{id}/download` |
| Realtime | `GET /sites/{site}/snapshot`, `GET /sites/{site}/stream` (SSE), `GET /sites/{site}/events` |
| Admin | `GET /sites/{site}/members`, `PUT/DELETE .../members/{user}`, `GET .../diagnostics`, `GET/POST .../backups`, `POST .../backups/{id}/verify`, `GET .../audit` |
| Health | `GET /health`, `GET /features`, `GET /openapi.json` |

## Example: a safe retry

```bash
curl -s -c jar -H 'content-type: application/json' -H 'X-EG-CSRF: 1' \
  -d '{"user":"ravi"}' http://127.0.0.1:8790/api/v1/session

# approve version 4 of an order; repeating this exact call replays the first answer
curl -s -b jar -X POST -H 'X-EG-CSRF: 1' -H 'If-Match: 4' -H 'Idempotency-Key: approve-wo-1' \
  -H 'content-type: application/json' -d '{}' \
  http://127.0.0.1:8790/api/v1/sites/RVB/orders/<order id>/approve
```

## Example: series for a chart

`GET /api/v1/sites/RVB/channels/p101-vib/series?resolution=auto&from=...&to=...` returns
`{channel, source, bucketSec, buckets:[{bucketStart, count, min, max, mean, last}]}`. `source` says
whether raw samples or the minute or hour rollups were used. A bucket with no readings is missing
from the list, so a chart shows a gap, never a zero.

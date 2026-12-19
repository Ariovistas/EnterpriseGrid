# Metrics and definitions

Reports are computed from the immutable work-event history "as of" a chosen time, in each site's
local days, so the same question asked later gives the same answer. The definitions carry a version
(`eg-metrics-1`), which every export names in its header.

| Metric | Definition |
|---|---|
| Created | Orders created that site-local day. |
| Approved | Approvals recorded that day. An order reopened and approved again counts again. |
| Canceled | Cancellations recorded that day. |
| Due | Orders due that day that were not canceled by the end of the day (or by "as of", for today). |
| Approved on time | Due orders whose first approval was at or before their due time. |
| Compliance | Approved on time ÷ due. `N/A` when nothing was due; never shown as 0 % or 100 %. |
| Backlog (end of day) | Orders neither approved nor canceled at the end of the day. |
| Overdue | Open orders whose due time has passed. |
| Telemetry coverage | Received readings ÷ expected readings (window ÷ expected interval) per channel and site-local day; today counts up to now. |
| Freshness | `FRESH` if the newest reading is newer than the channel's stale-after limit, `STALE` if older, `NO_DATA` if there is none. |

## Exports

An export is a background job. Its file has a comment header (kind, site, as-of time, definitions
version), at most 50,000 rows, and a SHA-256 digest; the same request returns the same bytes and
digest. Cells starting with `=`, `+`, `-`, `@`, tab or carriage return are prefixed with `'` so a
spreadsheet treats them as text. Downloads are refused with `410 expired` after 24 hours.

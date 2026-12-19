# Security

EnterpriseGrid 1.0.0 is a portfolio project with a **stand-in sign-in**. Run it on your own machine
or a private network you control; don't expose it to the internet.

## Supported versions

| Version | Supported |
|---|---|
| 1.0.x | Yes |
| 0.1.0-beta | No |

## Reporting a problem

Please open a GitHub issue with steps to reproduce. For anything that shouldn't be public, use
GitHub's private vulnerability reporting on the repository instead of an issue.

## What the code does to stay safe

- **Sign-in is a stand-in.** Anyone who can reach the server can pick any demo user. The server binds
  to `127.0.0.1` by default. A real deployment needs OIDC in front (the plan names Keycloak).
- **Sessions** live in server memory in an `HttpOnly; SameSite=Strict` cookie with a sliding idle
  timeout. Every request that changes something also needs the `X-EG-CSRF: 1` header.
- **Site isolation.** Every query is scoped to a site the user belongs to; another site answers `404`.
  Membership changes take effect on the next request, and the last admin of a site can't be removed.
- **Versioned writes.** `If-Match` on every change and `Idempotency-Key` on actions prevent lost
  updates and double actions. Work events are append-only (database triggers refuse edits).
- **Rate limits** on sign-in and ingest; JSON bodies are capped at 256 KB; drafts have a size limit.
- **Telemetry source tokens** are random and stored only as SHA-256 hashes. A source can post only to
  its own channels.
- **Content Security Policy**: same-origin scripts only, no inline script, `frame-ancestors 'none'`,
  plus `X-Content-Type-Options: nosniff` and a strict referrer policy.
- **Signed cursors.** List cursors are HMAC-signed so a client can't page into another site.
- **Exports** neutralize spreadsheet formulas, carry a SHA-256 digest and expire after 24 hours.
- **Backups** carry a manifest of row hashes; `verify` detects edited or missing rows.
- **Container** runs as a non-root user with data in one volume.
- **No secrets in the repository.** Every token, key and name in code, tests and docs is fictional.

## Safety

Nothing in EnterpriseGrid writes to equipment. Telemetry is simulated or read only, and alerts are
advisory prompts for a person, not a safety system.

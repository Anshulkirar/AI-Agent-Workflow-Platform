# Logs and error tracking

## Log format

Every service writes one JSON object per line to stdout:

```json
{"level":"error","time":"2026-01-01T10:00:00.000Z","service":"worker","env":"production",
 "traceId":"…","runId":"…","event":"run_failed","code":"LLM_TIMEOUT","attempt":1,"err":{…},"msg":"run_failed"}
```

| Field     | Meaning |
|-----------|---------|
| `reqId`   | One HTTP request. The gateway creates it, services reuse it, and it is in the `x-request-id` response header and in 5xx error bodies. |
| `traceId` | One chain of work across services (W3C `traceparent`). For a run in the worker it is the run id without dashes. |
| `runId`   | An execution run. The execution service logs `run queued` with the request's ids and the run's trace id. |
| `jobId`   | A knowledge or email job. |

Errors from the API keep one shape: `{"error":{"code","message","requestId"?}}`.

The Next.js server logs failed page and route requests in this shape; its startup lines are plain text.

## Redaction

Passwords, tokens, cookies, API keys, DSNs and credentials in URLs are replaced by `[redacted]` in
logs and error reports (`packages/observability/src/scrub.ts`). This is a safety net based on names
and patterns: still do not log request bodies, run inputs or credentials.

With `EMAIL_PROVIDER=console` outside production, the worker prints whole emails, including reset
links. Never ship development logs to shared storage.

## Error tracking (Sentry)

Off until a DSN is set. Use a separate environment name (and ideally project) per deployment.

| Variable | Used by |
|----------|---------|
| `SENTRY_DSN` | gateway, services, worker |
| `SENTRY_DSN_WEB` | Next.js server |
| `NEXT_PUBLIC_SENTRY_DSN` | browser; **build time**, so rebuild `web` after changing it |
| `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | all (release does not apply to the browser) |

Reported: server errors (5xx), crashes (uncaught exceptions and unhandled rejections), browser
errors, and runs that failed for good, tagged with run, source, organization and attempt. Not
reported: client errors, running out of credits, run inputs and outputs, request headers or bodies.
Browser stack traces are minified, because source maps are not uploaded.

## Central log collection

Add `docker-compose.logging.yml` to `COMPOSE_FILE` and set `GRAFANA_ADMIN_PASSWORD`:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml:docker-compose.logging.yml
```

Grafana listens on the server's loopback only. From your machine:
`ssh -L 3001:127.0.0.1:3001 user@server`, then open http://localhost:3001 (user `admin`) and go to
Explore. Logs are kept for 14 days.

```
{service="worker"} | json | runId="<run id>"
{project="agentflow"} | json | reqId="<request id>"
{project="agentflow", level="error"}
```

Debugging a failed run: search the worker by `runId` for `run_failed` (error, code, attempt), then
read the run's own log in the app for its model and tool steps.

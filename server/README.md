# Drift Bottle API

Zero-dependency Node.js API for the first backend pass.

## Run Locally

```powershell
npm run api
```

Default URL:

```text
http://localhost:8787
```

Health check:

```powershell
Invoke-RestMethod http://localhost:8787/api/health
```

## Environment

The server reads environment variables directly. It does not load `.env` files by itself.

```text
API_HOST=0.0.0.0
API_PORT=8787
CORS_ORIGIN=http://localhost:3018
DRIFT_DATA_DIR=./server-data
RETURN_DEV_CODE=1
```

Tencent CloudBase Run currently maps the existing `oc-token-demo-api` service to
container port `3101`. The root `Dockerfile` sets `API_PORT=3101` for that
deployment target.

On PowerShell:

```powershell
$env:API_PORT='8787'
$env:CORS_ORIGIN='http://localhost:3018'
npm run api
```

## Routes

Public:

```text
GET  /api/health
GET  /api
POST /api/auth/send-code
POST /api/auth/verify-code
```

Bearer token required:

```text
GET  /api/session
POST /api/auth/logout
GET  /api/quota
POST /api/quota/spend
GET  /api/demo-state
PUT  /api/demo-state
GET  /api/island-state
PUT  /api/island-state
```

## Data

Data is written to:

```text
server-data/db.json
```

This is intentionally simple for the first backend milestone. On Tencent Cloud, keep this file only for smoke tests and move persistence to MySQL/PostgreSQL/CloudBase before real users.

The CloudBase Run Docker image writes to `/tmp/drift-bottle-data` by default.
That is only suitable for smoke tests because container files are not durable
across restarts, redeploys, or multiple instances.

## Auth Flow Example

```powershell
$send = Invoke-RestMethod `
  -Method Post `
  -Uri http://localhost:8787/api/auth/send-code `
  -ContentType 'application/json' `
  -Body '{"email":"test@qq.com"}'

$verify = Invoke-RestMethod `
  -Method Post `
  -Uri http://localhost:8787/api/auth/verify-code `
  -ContentType 'application/json' `
  -Body (@{ email = 'test@qq.com'; code = $send.devCode } | ConvertTo-Json)

$headers = @{ Authorization = "Bearer $($verify.token)" }
Invoke-RestMethod -Headers $headers http://localhost:8787/api/session
```

# The Dormammu Loop

A visual workflow engine for DAGs (directed acyclic graphs). You draw a workflow in the browser as a graph of nodes: triggers, data transforms, HTTP calls, emails, database writes, delays and branches. Each node runs as a job on separate worker processes, through a Redis queue. A node starts only after its parents have finished, failed nodes are retried with backoff, and every run is saved in MongoDB. The browser shows each run live as it executes.

## Features

- **Visual builder**: drag nodes from a palette, connect them and edit each node's config. Cycles turn red as soon as you draw them, and the server rejects them on save.
- **Dependency-based execution**: nodes run in topological order. Independent branches run in parallel, and a branch that is not taken is marked `skipped`, not `failed`.
- **Three ways to start a run**: by hand ("Run now"), by an HTTP webhook with a shared secret, or on a cron schedule.
- **Distributed workers**: any number of worker processes take jobs from Redis. Each worker runs several jobs at once.
- **Retries**: exponential backoff with jitter, a retry cap per node, and a dead-letter queue for nodes that fail for good.
- **Crash recovery**: if a worker dies, its job goes back to the queue. A recovery pass repairs runs whose jobs went missing or failed.
- **Idempotent side effects**: every node has a stable idempotency key, so a retried database write never creates a second row.
- **Run history and logs**: every run and every node keeps timestamps, inputs, outputs, errors and a short log.
- **Live updates**: a Server-Sent Events stream colours the nodes on the canvas while the run executes.

## Architecture

```mermaid
flowchart LR
  UI["Browser UI"] -->|"/api"| VITE["Vite dev server"]
  VITE --> API["Express API"]
  API -.->|"live events"| VITE
  API --> MONGO[("MongoDB")]
  API -->|"jobs, schedules"| REDIS[("Redis")]
  REDIS -->|"jobs"| WORKER
  subgraph WORKER["Worker process"]
    NW["Node worker"]
    CW["Cron worker"]
    RL["Recovery loop"]
  end
  WORKER --> MONGO
  WORKER -->|"failed nodes"| REDIS
  WORKER --> EXT["HTTP APIs and SMTP"]
```

How one run flows through the system:

1. A run starts in one of three ways: "Run now" in the UI, a webhook call, or a cron tick. The API saves a `Run` and one `NodeRun` per node (all `pending`) in MongoDB. Then it puts the trigger node's job on the `node-runs` queue.
2. A worker takes the job, marks the node `running`, executes it and saves the result.
3. The same worker then decides each child: it queues the children that are ready and marks the children that can no longer run as `skipped`.
4. When every node has reached a final state, the worker writes the run's final status.
5. While this happens, the API reads MongoDB every 500 ms for each open live view and pushes the changes to the browser.

### Who does what

| Part | Responsibility |
|---|---|
| Redis | Stores the queues: node jobs (`node-runs`), cron schedules (`workflow-triggers`) and the dead-letter queue (`node-runs-dlq`). |
| BullMQ | Creates and hands out jobs, holds a lock on each running job, retries with backoff, runs delayed jobs (Delay nodes) and cron schedules. |
| DAG engine (`shared/`) | Pure code with no database or Redis. Validates graphs, detects cycles, gives the topological order, and decides when a node is ready, skipped or done. Runs the node types. |
| MongoDB | The source of truth: workflows, runs, node runs (states, inputs, outputs, logs) and the records written by Database Write nodes. |
| Express API | REST endpoints, the webhook endpoint, the live event stream, and keeping the cron schedules in step with the saved workflows. |
| Worker processes | Run node jobs and cron ticks, and run the recovery pass. |
| React app (`client/`) | The builder, the run history and the live run view, with React Flow for the canvas. |

### Project layout

```
shared/   graph model, cycle detection, topological sort, node types, validation (pure code)
server/   Express API, MongoDB models, queues, services, live event stream
worker/   node worker, cron worker, recovery
client/   React + React Flow app
tests/    automated tests, example workflows (tests/fixtures/), local mock API (tests/mock/)
```

## Requirements

- **Node.js 24 or newer.**
- **A Redis-compatible server** on `127.0.0.1:6379` (or set `REDIS_HOST` / `REDIS_PORT`).
  - On Windows, use Memurai, installed as a Windows service. Its config file is `C:\Program Files\Memurai\memurai.conf`.
  - Elsewhere, use Redis (`redis.conf`).
  - Required: `maxmemory-policy noeviction`. BullMQ needs Redis to never evict job data.
  - Recommended: `appendonly yes` (AOF persistence), so queued jobs survive a Redis restart.
  - The config file is read when the server starts, so restart the service after a change (Memurai: `net stop memurai` and `net start memurai` in an administrator shell).
- **MongoDB**: a MongoDB Atlas cluster or any MongoDB server. With Atlas, allow your IP address under Network Access.
- **SMTP account (optional)**: needed only for Send Email nodes. The defaults point to Brevo.

## Setup

```powershell
npm install
Copy-Item .env.example .env
```

Then fill in `.env`:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | Port of the Express API. The UI's dev server sends `/api` requests to this port. |
| `MONGODB_URI` | (required) | MongoDB connection string, starting with `mongodb://` or `mongodb+srv://`. |
| `REDIS_HOST` | `127.0.0.1` | Redis host. |
| `REDIS_PORT` | `6379` | Redis port. |
| `WORKER_CONCURRENCY` | `5` | Node jobs one worker process runs at the same time (1 to 100). |
| `SMTP_HOST` | `smtp-relay.brevo.com` | SMTP server for Send Email nodes. |
| `SMTP_PORT` | `587` | SMTP port. Port 465 uses TLS from the first byte; any other port requires STARTTLS. |
| `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` | empty | Set all three to turn on Send Email, or leave all three empty. Without them, Send Email nodes fail at once. |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASS` | empty | Optional login. Set both to require a username and password (HTTP Basic Auth) for the whole app except the webhook route, which keeps its own secret. Leave both empty for no login. The user may not contain `:`. |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASS` | empty | Optional login. Set both to require a username and password (HTTP Basic Auth) for the whole app except the webhook route, which keeps its own secret. Leave both empty for no login. The user may not contain `:`. |
| `ALLOW_LOCAL_HTTP` | `false` | **Local only.** `true` lets HTTP Request nodes call loopback addresses (`127.0.0.1`), which the local mock API needs. Every other private address stays blocked. |

The npm scripts load `.env` with Node's `--env-file-if-exists`. A variable already set in your shell takes precedence over the same variable in `.env`. Restart the server and the worker after you change `.env`.

## Running locally

Make sure Redis is running. Then open four terminals in the project folder:

```powershell
npm run dev      # Express API on http://localhost:4000 (restarts on file changes)
npm run worker   # one worker process; start more in more terminals to share the work
npm run client   # the UI on http://localhost:5173
npm run mock     # mock API on http://127.0.0.1:4001 (used by the HTTP Request examples)
```

Open `http://localhost:5173`. The Vite dev server serves the React app and forwards every `/api` request, including the live event stream, to the API.

- The API also has `npm start`, which runs it without restarting on file changes.
- The worker also has `npm run worker:dev`, which restarts it on file changes.

At startup, the server and the worker check MongoDB and Redis, and exit with a clear message if either cannot be reached. On Ctrl+C they shut down cleanly: a worker waits for the jobs it is running, and the server closes its live streams.

## Using the UI

- **Workflow list (left)**: the saved workflows, most recently changed first, and a "New workflow" button. If you leave a workflow with unsaved changes, the UI asks before discarding them.
- **Palette**: all 11 node types, in four groups: Triggers, Logic, Integrations and Testing. Drag one onto the canvas. Each starts with a valid default config.
- **Canvas**:
  - Drag from a node's right handle to another node's left handle to connect them. A Conditional node has two output handles, `true` and `false`.
  - The canvas refuses self-loops, edges into a trigger and duplicate edges.
  - Select a node or an edge and press Delete or Backspace to remove it.
  - A cycle turns its nodes red at once, and the toolbar shows the loop.
- **Node tab**:
  - Edit the node's id, description and config. The config is JSON, and a JSON error is shown at once and blocks Save.
  - For a Webhook trigger, the tab shows the webhook URL and the header to send.
- **Toolbar**: the workflow name, Save and the save status (Saved, Unsaved changes, Saving…). The server checks every save, and its error details are listed in the toolbar.
- **Runs tab**:
  - Type the run input as a JSON object, then press "Run now". Run now is available once the workflow is saved and has no unsaved changes, because a run always uses the saved workflow.
  - Below the input is the run history, with the newest 50 runs.
- **Run view**: opens for a new run or a run picked from the history. It shows:
  - the run's own copy of the graph, even if the workflow was edited later;
  - node colours by state: pending, running, success, failed, skipped;
  - badges: attempt N of M, retrying, waits until (Delay), branch (Conditional), recovered;
  - a combined timeline of all log lines.

  Click a node to see its log lines, errors, and full input and output. "Back to editor" returns to the editor with your edits kept.

## Node types

Every node has an `id` (1 to 64 letters, digits, `_` or `-`), a `type`, an optional `description` and a `config`. Every node's config also accepts `retries` (see [Retries](#retries-backoff-and-the-dead-letter-queue)).

| Type | Config | Output |
|---|---|---|
| `manual` (trigger) | none | The run input (`{}` if none was given). |
| `webhook` (trigger) | `{ secret }`: 16 to 256 printable ASCII characters, no spaces | The request body. |
| `cron` (trigger) | `{ pattern, payload? }`: a 5-field cron pattern (minute hour day-of-month month day-of-week) and an optional fixed object | `{ scheduledAt, payload }` |
| `transform` | `{ mapping?, set? }`, at least one of them. `mapping` maps output keys to dot paths in the input (`{ "email": "customer.email" }`); `set` adds fixed values. | The new object. |
| `delay` | `{ ms }`: 0 to 86,400,000 (24 hours) | The input, unchanged. |
| `conditional` | `{ path, operator, value }`. `operator` is `eq`, `neq`, `gt`, `gte`, `lt` or `lte`; `gt`, `gte`, `lt` and `lte` need numbers. Its outgoing edges carry the branch `true` or `false`. | The input, unchanged. |
| `merge` | none. Needs at least 2 parents. | `{ outputs, failed, skipped }`: the outputs of the parents that succeeded, and the ids of the parents that failed or were skipped. |
| `httpRequest` | `{ method, url, query?, headers?, timeoutMs? }`. `method` is `GET` or `POST`; `query` maps URL parameters to dot paths in the input; `timeoutMs` is 1 to 30000 (default 10000). | `{ status, body }`: the body is parsed when it is JSON, and is text otherwise. |
| `sendEmail` | `{ to, subject }` or `{ toPath, subject }`: one recipient, fixed or read from the input; a subject of 1 to 200 characters. The body is the input as formatted JSON. | `{ to, subject, messageId }` |
| `databaseWrite` | `{ table, mapping? }`: `table` is a label of 1 to 64 letters, digits, `_` or `-`. The whole input is written, or only the mapped fields. | The input, unchanged. |
| `flaky` | `{ failTimes }`: fails on attempts 1 to `failTimes`, then succeeds. For testing retries. | The input, unchanged. |

A trigger receives the run input. A node with one parent receives that parent's output. A node with several parents receives an object keyed by parent id. Inputs and outputs must be plain JSON of at most 1 MB, and keys may not start with `$` or contain `.`.

## How a run executes

- **Only DAGs are accepted.** A workflow is checked when it is saved: exactly one trigger node, no cycles (found with Kahn's algorithm), known node types, valid configs, at most 200 nodes. A rejected save returns every problem at once.
- **Node states**: `pending`, `running`, `success`, `failed`, `skipped`.
- **A node waits for all its parents.** It is decided only when every parent has a final state (`success`, `failed` or `skipped`).
- **Followed edges.** An edge is followed when its parent succeeded and, for a Conditional, the edge's branch is the one the parent picked.
  - A node whose incoming edges are all followed runs.
  - A node with any edge not followed is `skipped`. So the branch a Conditional did not pick is skipped, and the descendants of a failed node are skipped.
  - Branches that do not depend on the failed node keep running.
- **Merge collects partial results.** It runs once all its parents are final and at least one succeeded. Its output lists the parents that failed or were skipped. If no parent succeeded, the Merge is skipped.
- **Run status.** A run is `running` while it executes. When all nodes are final, it is `success` if no node failed, and `failed` if any node failed. Each node's own state shows which parts worked.
- **Each node is queued once.** A node is queued or skipped only by winning a conditional update on its `NodeRun` in MongoDB (it must still be `pending` and not yet queued), so two workers can never queue the same node twice. The job id is `<runId>-<nodeId>`.
- **Delay waits in Redis.** A Delay node's job is added as a BullMQ delayed job. While it waits, it holds no worker slot, and it survives a worker restart.
- **Node timeout.** A node may run for at most 60 seconds in the worker. After that it is aborted, and the timeout counts as a normal, retryable failure.

## Retries, backoff and the dead-letter queue

- `retries` is the number of extra attempts after the first: 0 to 10, default 3 (so 4 attempts).
- **Backoff** uses BullMQ's exponential backoff with jitter (delay 1000 ms, jitter 0.5). Retry 1 waits 0.5 to 1 s, retry 2 waits 1 to 2 s, retry 3 waits 2 to 4 s, and so on.
- **Failures that retrying cannot fix fail the node at once**, without using up its attempts. Examples:
  - bad input, or a missing path in the input;
  - an invalid branch;
  - output that is not plain JSON;
  - an HTTP 4xx other than 408 and 429, a 3xx, or a blocked address;
  - an SMTP 5xx reply other than 503;
  - Send Email without SMTP settings.
- **Failures that are retried**: network errors, timeouts, HTTP 408, 429 and 5xx, SMTP 4xx and 503, and database errors.
- **Dead-letter queue.** When a node fails for good (on its last attempt, or at once for the failures above), it is saved as `failed`, and one entry is added to the `node-runs-dlq` queue with `{ runId, nodeId, nodeType, error, attempts, failedAt }`. The run then continues by the normal rules.
- **Errors outside the node.** If MongoDB or Redis fails while a job is being handled, the job is retried with the same backoff.

## Delivery, idempotency and crash recovery

- **At-least-once delivery.** BullMQ can deliver a job more than once, for example after a worker crash. So the job handler is safe to run twice:
  - a node that is already final is never executed again;
  - every state change is a conditional update.
- **Idempotency key.** Every node gets the key `runId:nodeId`. It is the same on every attempt and every redelivery, and different for each node and each run.
  - **Database Write** stores one row per `(runId, nodeId)` in the `records` collection, using a unique index and an upsert. A retry updates that row and never adds a second one.
  - **HTTP Request** (POST) sends the key in an `Idempotency-Key` header, so the receiving service can spot repeats.
  - **Send Email** is at-least-once: a retry after a send sends the email again. The key travels in an `X-Idempotency-Key` header for tracing.
- **Stalled jobs.** While a worker runs a job, BullMQ holds a 30-second lock on it and renews the lock continuously. This acts as the worker's heartbeat. If the worker crashes, the lock expires, and BullMQ's stalled-job check (every 30 s) moves the job back to the queue for another worker.
- **Recovery pass.** Every worker runs a recovery pass at startup and then every 60 seconds. For each run that is still `running`, it:
  - adds the job again for a queued node whose job is missing;
  - retries a node's job that ended in BullMQ's failed list, with fresh attempts, up to 3 times per node. After that the node is marked `failed` and the run continues;
  - fails a run that never started, once it is older than 5 minutes;
  - writes the final status of a run whose nodes are all final.

  Every action is a conditional or idempotent update, so several workers can run the pass at the same time.

## Triggers

- **Run now**: `POST /api/workflows/:id/runs` works for every workflow, whatever its trigger. The run is recorded with trigger `manual`.
- **Webhook**: `POST /api/webhooks/:workflowId`, with the secret in the `X-Webhook-Secret` header and a JSON object as the body. The checks happen in this order:
  1. `404` if the workflow does not exist or its trigger is not a webhook. The answer is the same for both, so other workflows are not revealed.
  2. `401` if the secret is missing or wrong. The secrets are compared through their SHA-256 hashes in constant time, before the body is read.
  3. `400` or `413` if the body is malformed JSON, empty, not a JSON object, or larger than 2 MB.

  The body becomes the run input. The answer is `202` with the run id. Request headers are never stored.
- **Cron**:
  - The `pattern` runs in the server's local time, at most once a minute.
  - Each cron workflow has one BullMQ Job Scheduler on the `workflow-triggers` queue. A worker turns each tick into a run with input `{ scheduledAt, payload }`.
  - Each tick creates exactly one run: the tick's job id is stored on the run with a unique index, so a tick that is retried or delivered twice finds the existing run.
  - The schedules follow MongoDB. Every save through the API creates, updates or removes the workflow's schedule. At startup, the server syncs every schedule and removes any schedule left without a cron workflow.
  - A worker must be running for ticks to fire. A tick that comes due while no worker is running runs once when a worker starts.

## Integrations and safety

- **HTTP Request**:
  - Only `http` and `https` URLs are allowed, with no username or password in the URL.
  - Every resolved address is checked before connecting, and the socket connects only to the checked addresses. Blocked: loopback, private ranges, link-local (including the cloud metadata address `169.254.169.254`), CGNAT, documentation, multicast and reserved ranges. Over IPv6, only global unicast addresses are allowed, and IPv4-mapped addresses are checked as IPv4.
  - Redirects are not followed.
  - Responses are capped at 256 KB.
  - Error messages show the method, host and path only, never the query string or headers.
- **Send Email**:
  - Uses Nodemailer over SMTP. STARTTLS is required, except on port 465.
  - Connection and greeting timeouts are 10 s; the socket timeout is 20 s.
  - The node timeout closes an unfinished SMTP connection.
  - The body is capped at 256 KB.
  - The SMTP password is never logged and is masked in error messages.
  - A Send Email node succeeds when the SMTP server accepts the message.
- **Database Write**: writes to the single `records` collection, with `table` stored as a field. Each record is capped at 256 KB.

## Logs and the live stream

- **Logs.** Every run and every node keeps a log of timestamped lines, for example:
  - `queued`
  - `attempt 1 of 4 started`
  - `attempt 1 of 4 failed, retrying: …`
  - `success`
  - `skipped`
  - `run success`

  Each line is written in the same MongoDB update as the state change it describes, so the lines are always in order and always match the saved state. The newest 100 lines are kept, and `logCount` counts every line ever written. A line is at most 500 characters. A `success` line carries a 500-character preview of the output.
- **Live stream.** `GET /api/runs/:runId/events` is a Server-Sent Events stream:
  - `snapshot`: the run and every node, with their logs so far;
  - `node`: what changed on one node, plus its new log lines;
  - `run`: what changed on the run;
  - `end`: the final status. The server then closes the stream.

  The server polls MongoDB every 500 ms for each open stream, and sends a `: ping` comment every 15 s. After a reconnect, the stream starts again with a fresh snapshot. The stream never carries node inputs, outputs or configs; the full data comes from `GET /api/runs/:runId`.

## API

All endpoints are under `/api`. Request and response bodies are JSON, and a request body can be at most 2 MB.

| Method | Path | Body | Response |
|---|---|---|---|
| `POST` | `/api/workflows` | `{ name, description?, nodes, edges }` | `201`, the saved workflow with its `id` |
| `GET` | `/api/workflows` | | The workflows (`id`, `name`, `description`, `nodeCount`, dates), most recently changed first |
| `GET` | `/api/workflows/:id` | | The workflow |
| `PUT` | `/api/workflows/:id` | `{ name, description?, nodes, edges }` | The saved workflow |
| `POST` | `/api/workflows/:id/runs` | `{ input? }` | `202 { runId, status }` and a `Location: /api/runs/<runId>` header |
| `GET` | `/api/workflows/:id/runs` | | The newest 50 runs (`id`, `status`, `trigger`, `error`, `startedAt`, `finishedAt`, `createdAt`) |
| `GET` | `/api/runs/:runId` | | `{ run, nodeRuns }`: the run with its graph copy and input, and every node run in topological order, with input, output, state, attempts, timestamps, errors and logs |
| `GET` | `/api/runs/:runId/events` | | Server-Sent Events stream (see above) |
| `POST` | `/api/webhooks/:workflowId` | Any JSON object; header `X-Webhook-Secret` | `202 { runId, status }` and a `Location` header |

The workflow body:

- `nodes`: `[{ id, type, config?, description?, position? }]`, where `position` is `{ x, y }`, used by the canvas.
- `edges`: `[{ source, target, branch? }]`, where `branch` is `"true"` or `"false"` on edges leaving a Conditional.
- `name`: at most 100 characters. `description`: at most 500 characters.

Errors have the shape `{ "error": { "code", "message", "details"? } }`. `details` lists every problem (for example every validation error in a workflow).

| Status | Code | When |
|---|---|---|
| 400 | `BAD_REQUEST` | Invalid workflow, invalid run input, or a body of the wrong shape. |
| 400 | `INVALID_JSON` | The body is not valid JSON. |
| 400 | `VALIDATION_ERROR` | The database rejected the data. |
| 401 | `UNAUTHORIZED` | Missing or wrong webhook secret. |
| 404 | `NOT_FOUND` | Unknown workflow, run or webhook. |
| 404 | `ROUTE_NOT_FOUND` | Unknown URL. |
| 413 | `PAYLOAD_TOO_LARGE` | The body is larger than 2 MB. |
| 500 | `INTERNAL_ERROR` | Unexpected server error. |
| 503 | `SERVICE_UNAVAILABLE` | Redis could not take the run. Or, after a save, the cron schedule could not be updated: the workflow is saved, and saving it again with `PUT` fixes the schedule. |

## Example workflows

The folder `tests/fixtures/` holds eight example workflows as JSON files, numbered 1 to 8 (`workflow-<number>-<name>.json`). Each one shows one part of the engine:

| # | What it shows | Example run input |
|---|---|---|
| 1 | A straight line: Manual → Transform → Delay (2 s) → Database Write → Send Email. | `{ "orderId": "A-100", "customer": { "email": "you@example.com" }, "amount": 42 }` |
| 2 | Parallel branches: two HTTP Requests to the mock suppliers run at the same time, then Merge → Transform → Send Email with both prices. | `{ "product": "keyboard" }` |
| 3 | Retries: a Flaky node fails twice and succeeds on attempt 3, then Send Email. | `{ "email": "you@example.com" }` |
| 4 | Branching: HTTP Request to the mock weather API, then a Conditional (temperature above 35). The `true` branch sends an email; the `false` branch runs a Transform; the other branch is skipped. | `{ "city": "Delhi" }`. Delhi (40) and Dubai (38) are hot; London (18) and Oslo (5) are not. Any other city returns 404, so `weather` fails at once and the rest is skipped. |
| 5 | Failure isolation: a Flaky node that always fails, next to an independent Transform. The Merge runs with partial results and Send Email reports them. The run is `failed`, while the independent branch shows `success`. | `{ "orderId": "A-100" }` |
| 6 | Webhook: the request body is normalized, a Conditional checks `priority`, and a high priority sends an email. A low priority skips the email; a missing `priority` fails at once. | Webhook body `{ "title": "Disk full", "priority": "high" }` |
| 7 | Cycle rejection: A → B → C → A is rejected on save. | (not saved) |
| 8 | Idempotency: Database Write, then a Flaky node that fails once, then Send Email. The retry of Flaky does not write the record again: `records` holds one row for the run. | `{ "orderId": "A-100", "email": "you@example.com" }` |

Before you run them:

- Examples 2 and 4 call the mock API. Start `npm run mock` and set `ALLOW_LOCAL_HTTP=true` in `.env`.
- Send Email nodes need the SMTP variables.
- `example.com` addresses are accepted by SMTP servers but never delivered. To receive the mail, use your own address in the run input (examples 1, 3 and 8) or in the node's `to` (examples 2, 4, 5 and 6).

**Save and run from PowerShell** (with the API on port 4000). Any HTTP client works the same way.

```powershell
$api = 'http://localhost:4000/api'

$wf = Invoke-RestMethod -Method Post -Uri "$api/workflows" -ContentType 'application/json' `
  -Body (Get-Content -Raw tests/fixtures/workflow-4-branching.json)

$run = Invoke-RestMethod -Method Post -Uri "$api/workflows/$($wf.id)/runs" -ContentType 'application/json' `
  -Body '{ "input": { "city": "Delhi" } }'

Invoke-RestMethod "$api/runs/$($run.runId)"
```

Saved workflows appear in the UI's workflow list. Open one, go to the Runs tab, type the input and press "Run now" to watch it live.

**The webhook example (6).**

1. Before saving, give the `hook` node a secret of your own: 16 to 256 printable characters, no spaces. You can set it in the UI's Node tab and save, or like this:

   ```powershell
   $body = Get-Content -Raw tests/fixtures/workflow-6-webhook.json | ConvertFrom-Json
   ($body.nodes | Where-Object id -eq 'hook').config.secret = '<your-webhook-secret>'
   $wf = Invoke-RestMethod -Method Post -Uri "$api/workflows" -ContentType 'application/json' `
     -Body ($body | ConvertTo-Json -Depth 10)
   ```

2. Then call the webhook:

   ```powershell
   Invoke-RestMethod -Method Post -Uri "$api/webhooks/$($wf.id)" `
     -Headers @{ 'X-Webhook-Secret' = '<your-webhook-secret>' } `
     -ContentType 'application/json' -Body '{ "title": "Disk full", "priority": "high" }'
   ```

**The cycle example (7)** answers `400` with the message `invalid workflow`. Its `details` start with `graph: contains a cycle: "A" -> "B" -> "C" -> "A"`. The file is a bare three-node loop, so the list also notes the missing trigger and the empty Transform configs. In the editor, drawing the same loop turns A, B and C red as soon as the last edge is connected.

### The mock API

`npm run mock` serves fixed answers on `http://127.0.0.1:4001`:

| Endpoint | Answer |
|---|---|
| `GET /weather?city=` | `{ city, temperature, unit: "C" }` for Delhi, Dubai, London and Oslo; 404 for any other city. |
| `GET /supplier-a/price?product=` | `{ supplier: "supplierA", product, price: 120 }` |
| `GET /supplier-b/price?product=` | `{ supplier: "supplierB", product, price: 110 }` |
| `GET /slow?ms=` | Waits `ms` milliseconds (0 to 60000), then `{ waitedMs }`. |

## Running the tests

```powershell
npm test
```

The tests need Redis on `127.0.0.1:6379`, and they use their own queue names. MongoDB runs in memory (the binary is downloaded by `npm install`), so the tests need no Atlas cluster and no `.env`.

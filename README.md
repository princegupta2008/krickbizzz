# Krikbuzz Live — Real-time Cricket Match Centre

A full-stack, mobile-first live cricket match centre with sequenced ball-by-ball fan-out, reconnect replay, over-run predictions with live scoring, AI-moderated fan chat, grounded "Ask the match" Q&A, AI innings summaries, Web Push wicket alerts and an offline-capable PWA scorecard.

## Quick start

```bash
npm install
npm run db:push          # sync Drizzle schema to MySQL (DATABASE_URL in .env)
npm run dev              # http://localhost:3000 (Vite + Hono API + WebSocket /ws)
```

Production build & start:

```bash
npm run build            # builds client to dist/public and bundles server to dist/boot.js
npm start                # NODE_ENV=production node dist/boot.js
```

Tests:

```bash
npx vitest run           # unit tests (overs, extras, wickets, chase end, prediction points, scrypt/JWT)
npm run test:contract    # live 24-check contract suite against a running server (default localhost:3000)
```

Demo accounts (seeded automatically on first boot):

| Role | Email | Password |
|---|---|---|
| Fan | `fan@krikbuzz.live` | `Fan@12345` |
| Admin | `admin@krikbuzz.live` | `Admin@12345` |

Any new email signed up through `POST /api/auth/signup` is always created as `fan` (a `role: "admin"` field in the signup body is ignored). Admins can be allowlisted via `ADMIN_EMAILS`.

## Architecture

```
Browser (React 19 + Vite PWA)
  ├── REST  /api/health, /api/auth/*, /api/matches/*, /api/push/*
  └── WS    /ws?matchId=demo&since=<seq>          (ws WebSocketServer on HTTP upgrade)
              │
Node / Hono server (api/boot.ts)
  ├── api/routes/contract.ts   REST contract + CORS + RBAC middleware
  ├── api/auth.ts              scrypt password hashes + HMAC-SHA256 JWT Bearer tokens
  ├── api/realtime/hub.ts      Per-match client sets, per-connection seq tracking, Redis bridge
  ├── api/engine/matchService  Single-writer promise lock, DB leader lease, ball/innings lifecycle
  ├── api/engine/cricket.ts    Pure cricket reducer: legal balls, overs, strike, T20 bowler limits
  ├── api/ai/services.ts       Async LLM commentary, LLM moderation, grounded Ask + numeric guardrail
  └── api/push.ts              web-push VAPID (persisted in DB) wicket push delivery
MySQL (Drizzle ORM)            users, matches (state JSON), balls, predictions, chat_messages,
                               innings_summaries, push_subscriptions, kv_store (VAPID + sim lease)
```

### Demo ball simulator
- Match `id: "demo"` runs **forever**, bowling **1 ball every 2 seconds** (inside the ≤3s requirement).
- `seq` is a strictly increasing per-match integer assigned inside a process-wide promise lock and protected by a unique index `(matchId, seq)`.
- Overs are counted from **legal balls only** (`overs = "completed.balls"`). Wides and no-balls add runs without advancing the legal-ball count. T20 rules: 20 overs, max 4 overs per bowler, 10 wickets or chase target ends an innings.
- After 20 overs / 10 wickets (or a completed chase), an AI innings summary with 3 highlights is generated, a 12-second innings break runs, then innings 2 (or the next loop's innings 1) starts while `seq` keeps increasing.
- Multi-instance safety: a MySQL lease row (`kv_store.sim_leader`) elects **one** simulator leader. Non-leader instances poll newly stored balls every 800 ms and fan them out to their own local WebSocket clients (and forward all messages via Redis pub/sub when `REDIS_URL` is set). Two-instance delivery was verified live.

## API contract

| Method & path | Auth | Result |
|---|---|---|
| `GET /api/health` | — | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email,password,name}` | — | `{ token, user }` (role always `fan` unless env-allowlisted) |
| `POST /api/auth/login` `{email,password}` | — | `{ token, user }` |
| `GET /api/matches` | — | Array of match summaries |
| `GET /api/matches/:id/balls?since=<seq>` | — | `{ balls: [...] }` every ball with `seq` greater than `since`, ascending |
| `WS /ws?matchId=<id>&since=<seq>` | — | Each ball: `{ type: "ball", seq: <integer>, ...scoreFields }` |
| `POST /api/matches/:id/predictions` `{innings,over,bucket}` | Bearer | 200 `{ prediction, ... }` · 409 if locked or duplicate · 400 invalid bucket |
| `GET /api/matches/:id/leaderboard` | — | Array of `{ rank, userId, name, points, ... }` |
| `POST /api/matches/:id/chat` `{text}` | Bearer | 200 `{ message }` · **422** on abuse · **429** over 5 msgs / 10s |
| `POST /api/matches/:id/ask` `{question}` | — | `{ answer }` |
| `POST /api/matches/:id/simulate` | Admin Bearer | 200 `{ simulated, balls, match }` (fan gets 403, no token 401) |

Extra endpoints used by the UI: `GET /api/matches/:id`, `/scorecard`, `/predictions/current`, `/predictions/my`, `GET /chat`, `GET /auth/me`, and `/api/push/*`. WebSocket clients also receive non-ball typed events (`chat`, `commentary`, `leaderboard`, `prediction_update`, `predictions_scored`, `match_reset`, `summary`), so clients must dispatch on `message.type === "ball"` when tracking ball sequences.

Predictions accept `bucket` in `"0-5" | "6-10" | "11+"` for the next unstarted over in the current innings. A prediction scores **10 points** for the exact run bucket, **3 points** for an adjacent bucket (`0-5`↔`6-10`↔`11+`), and **0** otherwise. Scoring runs automatically when the over's 6th legal ball is bowled.

## Walkthrough answers

### 1. How a reconnecting fan gets missed balls (and never sees them out of order)
1. Every delivery is assigned a monotonic integer `seq` under a single-writer lock and **committed to MySQL before being published** to WebSocket clients.
2. Every connected socket tracks `lastSeq` (the highest ball sequence it has actually been sent). Clients connect with their last seen sequence: `/ws?matchId=demo&since=<lastSeq>`.
3. On connect, the server **subscribes the socket to live fan-out first into a per-socket buffer**, and simultaneously queries MySQL `WHERE matchId=? AND seq>? ORDER BY seq ASC` (paged by 500 rows). Replayed rows update `lastSeq` as they are written.
4. Only after replay finishes are buffered live balls sorted by `seq` and flushed, skipping anything `<= lastSeq`. There is therefore **no gap** (a ball published during replay is already in the buffer) and **no duplicate or out-of-order delivery** (buffered rows already replayed are skipped).
5. Slow consumers (`bufferedAmount > 2 MB`) are disconnected rather than allowed to lag indefinitely — their client reconnects with `since` and replays from durable storage. If WebSockets are unreachable, the web client also polls `GET /balls?since=<lastSeq>` as an HTTP fallback.

### 2. How we stop the AI from inventing stats (or blocking the feed)
- **Commentary never blocks a ball:** the ball is stored and fanned out immediately (~5–15 ms DB work; measured 50-client fan-out max ~110 ms). An async queue (concurrency 2, bounded backlog) asks the model for one sentence from **only the ball's JSON** (batter, bowler, runs, extras, wicket, score after). The returned sentence is checked for numbers not present in the ball data and, if clean, saved to `ai_commentary` and pushed via a separate `type:"commentary"` event. Until it arrives, a deterministic ball-data commentary line is already shown.
- **Ask the match computes facts from SQL rows first:** we aggregate stored deliveries into a fact pack (top scorers, strike rates, bowling wickets/economy, fours/sixes/dot balls, over totals, highest over, powerplay runs, run rate, target/RRR) and prompt the model with *only* that fact pack, instructing it to refuse anything not present.
- **Numeric whitelist guardrail:** any digit in the model's answer must exist in the fact pack (or in the user's question). If the model invents a number, times out, or quota is exhausted, the backend falls back to an exact deterministic template computed directly from the fact pack.
- **Hard refusal layer:** clearly unanswerable topics (umpires, stadium/weather/pitch, player personal life, future results/World Cup, non-cricket general knowledge) are refused immediately with `"I don't have that information in the match data, so I can't answer it without guessing."` The model prompt also enforces refusal on anything else missing from facts.
- **Chat moderation:** hard profanity/threat patterns are rejected synchronously with HTTP 422; all other messages are classified by the LLM (`toxic` boolean with a prompt that separates cricket passion like "that bowler is getting smashed" from personal insults). If the LLM is rate-limited or down, a conservative local fallback classifier still catches personal insults and abuse.

### 3. What breaks first at 100,000 fans
1. **Single-process fan-out CPU and event-loop work**, not sockets: encoding JSON per client (if done naively) and iterating 100k sockets for one ball. We pre-serialize non-ball messages once and send immediately; ball JSON is small (~600 B) so 100k clients × 1 ball/2s ≈ 30 Mbps outbound (manageable on one well-provisioned NIC, but a single Node process caps out on serialization + socket write syscalls around tens of thousands of concurrent sockets).
2. **Reconnect thundering herd:** after a deploy or network blip, 100k clients reconnecting at once each run a replay query → DB connection/CPU saturation. Fix: jittered exponential backoff, replay pagination, and short replay from an in-memory ring buffer before hitting MySQL.
3. **Hot DB & fan-write contention:** predictions, chat (5 msgs/10s per fan → up to 50k msg/s theoretical, far less in practice) and AI calls compete for the DB and gateway. Chat is rate-limited and moderation is async-queued/cached per repeated text; leaderboard reads are cached and pushed on change rather than polled by 100k clients.
4. **Horizontal fan-out pattern:** stateless WS nodes behind a sticky/load-balanced L4 (or `ws` proxy) with **Redis pub/sub channels per match** (`krikbuzz:match:<id>`) and a **single elected ball simulator** publishing sequenced balls. At 100k concurrent fans you'd run ~8–20 WS nodes (~5k–12k sockets each) so any single instance loss only forces a fraction of fans through `since` replay.

## Bonus features implemented
- **Web Push wicket notifications** (`web-push`, VAPID keys persisted in DB, service worker `push` + `notificationclick` handlers, prune dead endpoints) plus local browser notifications as fallback.
- **PWA offline scorecard:** manifest + generated icons, network-first HTML, stale-while-revalidate static assets, never cache-first HTML, last scorecard/balls cached in `localStorage` and rendered with an offline banner when offline.
- **Voice "Ask the match":** Web Speech API (`en-IN`) microphone input + `speechSynthesis` spoken answers.
- **G1 multi-instance hub:** Redis pub/sub bridge (`REDIS_URL`) + DB leader election & cross-instance DB relay tested with 2 live server processes.

## Environment variables
Provided in `.env` on the platform: `DATABASE_URL`, `APP_SECRET`, `APP_ID`, `KIMI_AGENTGW_API_KEY`, `KIMI_AGENTGW_BASE_URL`.
Optional: `REDIS_URL` (Redis pub/sub fan-out), `PORT` (default `3000`), `ADMIN_EMAIL`, `ADMIN_PASSWORD` (initial admin seed), `ADMIN_EMAILS` (comma-separated signup admin allowlist).

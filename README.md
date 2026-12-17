# Touchline

**Every decision deserves a second look.** An autonomous tactical analyst for football, built for Anthropic's "Ask the Cottage" challenge (Cottage Clásico '26, 17 Dec 2026).

Claude follows a match replay through clock-bounded ClickHouse tools, detects material changes, tests competing explanations, records evidence-backed hypotheses and recommendations in a decision ledger, and reassesses them as the match moves on. Langfuse traces and scores every investigation.

Data: StatsBomb open data (UEFA Euro 2024 Final, Spain v England), replayed historically. Not live data.

- Status and test results: [IMPLEMENTATION.md](IMPLEMENTATION.md)
- Demo script and verified results: [DEMO.md](DEMO.md)
- Submission summary: [SUBMISSION.md](SUBMISSION.md)
- Engineering principles: [CLAUDE.md](CLAUDE.md)

## Run locally

Requirements: Node 22+, pnpm, Docker, a Claude Console account, and (optional) a Langfuse Cloud project.

```bash
pnpm install
cp .env.example .env.local          # fill in the values below

# ClickHouse (local Docker); use the same password in .env.local
docker run -d --name touchline-ch -p 8123:8123 \
  -e CLICKHOUSE_USER=default -e CLICKHOUSE_PASSWORD=<choose one> -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \
  -v touchline-ch-data:/var/lib/clickhouse --ulimit nofile=262144:262144 clickhouse/clickhouse-server:latest
# later: docker start touchline-ch

ant auth login                      # Claude credentials, or set ANTHROPIC_API_KEY in .env.local
pnpm ingest                         # downloads the match, creates all tables, the native JSON table and the
                                    # materialised view, loads and verifies row counts (safe to re-run)
pnpm dev                            # http://localhost:3000
```

`.env.local`:

| Variable | Purpose |
|---|---|
| `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_DB` | ClickHouse connection (`touchline` database) |
| `ANTHROPIC_API_KEY` | Optional locally if `ant auth login` was used |
| `LANGFUSE_PUBLIC_KEY` (`pk-lf-…`), `LANGFUSE_SECRET_KEY` (`sk-lf-…`), `LANGFUSE_BASE_URL` | Optional. Without them, investigations still run and the UI shows Langfuse as off |
| `LANGFUSE_PROJECT_ID` | Optional; used for trace links, otherwise looked up from the Langfuse API |
| `TOUCHLINE_MODEL`, `TOUCHLINE_EFFORT` | Optional overrides (defaults `claude-opus-5-5`, `medium`; the UI's Fast mode uses low effort and a 6-call tool budget) |

Open `http://localhost:3000/?session=<id>` to load a saved session; **New session** starts an empty one.

## Checks

```bash
pnpm exec tsc --noEmit && pnpm exec eslint . && pnpm build
pnpm check:detect                   # no-future-leakage invariant for the detector
python3 scripts/run-investigation.py 1200 -1 my-session            # live agent run at 20:00 (calls Claude)
python3 scripts/run-investigation.py 1500 1200 my-session          # 25:00: reassesses earlier entries
```

## API

- `GET /api/state?t=` · score, events, observations, metrics, all up to replay time `t` (seconds of play)
- `POST /api/investigate` `{ t, session_id, since_t?, question?, trigger_type?, effort?, budget? }` · one investigation as server-sent events
- `GET /api/ledger?session=&t=` · ledger entries with version history as visible at `t`
- `GET /api/momentum?t=` · 5-minute series from the materialised view (complete buckets before `t`)
- `GET /api/json-explorer?t=` · native JSON queries over StatsBomb documents up to `t`
- `GET /api/inspector`, `/api/evidence`, `/api/freeze`, `/api/telemetry`, `/api/quality` · Inspector, stored evidence, freeze frames, Langfuse status and scores

## Security limitations (local prototype)

Touchline is a hackathon prototype meant to run on **localhost only**. Automated review found issues that are **mandatory to fix before any public deployment**:

1. **No authentication** on any API route. Anyone who can reach the server can start investigations (spending Claude credits) and read or write any session's ledger.
2. **Session IDs come from the browser** (query parameter, request body, `?session=` URL override): sessions can be read, written or fixed by anyone who knows or sets the ID.
3. **Raw error messages** are returned to the client.

Planned fix: server-issued sessions in httpOnly cookies, a demo token plus rate limiting on `/api/investigate`, generic client errors. Credentials stay server-side in `.env.local` (never committed, never sent to the browser).

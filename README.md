# Touchline

**Every decision deserves a second look.** An autonomous tactical analyst for football, built for Anthropic's "Ask the Cottage" challenge (Cottage Clásico '26, 17 Dec 2026).

Claude watches a match replay through clock-bounded data tools, detects material changes, tests competing explanations, records evidence-backed hypotheses and recommendations in a decision ledger, and reassesses them as the match moves on.

Data: StatsBomb open data (UEFA Euro 2024 Final, Spain v England), replayed historically. Not live data.

Status and test results: see [IMPLEMENTATION.md](IMPLEMENTATION.md). Engineering principles: see [CLAUDE.md](CLAUDE.md).

## Run locally

Requirements: Node 20+, pnpm, Docker, and a Claude Console account.

```bash
pnpm install
cp .env.example .env.local          # set CLICKHOUSE_PASSWORD to match the container below

docker run -d --name touchline-ch -p 8123:8123 \
  -e CLICKHOUSE_USER=default -e CLICKHOUSE_PASSWORD=<choose one> -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \
  -v touchline-ch-data:/var/lib/clickhouse --ulimit nofile=262144:262144 clickhouse/clickhouse-server:latest

ant auth login                      # or set ANTHROPIC_API_KEY in .env.local
pnpm ingest                         # downloads and loads the match into ClickHouse, verifies row counts
pnpm dev
```

## Checks

```bash
pnpm exec tsc --noEmit && pnpm exec eslint .
pnpm check:detect                   # no-future-leakage invariant for the detector
python3 scripts/run-investigation.py 1500 -1 demo-session          # live agent run at 25:00 (calls Claude)
python3 scripts/run-investigation.py 3480 1500 demo-session        # later run: reassesses earlier entries
```

## API

- `GET /api/state?t=<seconds of play>`: score, recent events, observations and facts, metrics, 5-minute series, all up to `t`.
- `POST /api/investigate` `{ t, session_id, since_t?, question? }`: one agent investigation, streamed as server-sent events.
- `GET /api/ledger?session=&t=`: ledger entries with version history, as visible at `t`.

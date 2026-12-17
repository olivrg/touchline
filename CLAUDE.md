# Touchline

**Every decision deserves a second look.** Autonomous football tactical intelligence: football's tactical VAR.
Built for Anthropic's "Ask the Cottage" challenge, Cottage Clásico '26 hack night, Craven Cottage, 17 Dec 2026. **Revised deadline 18:00 GMT** (keep the last 25 minutes for rehearsal and submission); submit one link; 2-minute live demo. Also targeting the cross-challenge ClickHouse and Langfuse awards.

## Sponsor roles (mandatory, each must do real work)

- **Anthropic: intelligence.** Claude investigates, records and reassesses through real tool calls.
- **ClickHouse: analytical memory.** Events, freeze frames, clock-bounded metrics, the decision ledger and the agent trace all live in ClickHouse; the UI shows real counts, query activity and the ClickHouse result behind each piece of evidence.
- **Langfuse: accountability.** Every investigation is a Langfuse trace (agent → generations, tools, ClickHouse retrievals, number-guard checks, ledger writes), grouped by session, with reassessments linked to the original assessment. Observability must degrade gracefully and never break an investigation.

## Product

A tactical command centre, not a chatbot. Claude runs a continuous intelligence cycle over a match replay:

1. **Observe**: deterministic detectors flag meaningful statistical changes.
2. **Investigate**: Claude picks its own analytical tools and tests competing hypotheses.
3. **Recommend**: evidence-backed interventions with explicit trade-offs.
4. **Reassess**: revisit earlier ledger entries as new data arrives: reinforce, revise or withdraw.

Surfaces: chronological event stream / replay clock, pitch visualisations backed by evidence, persistent decision ledger, live investigation trace (every tool call visible), optional "Investigate this" for user-directed questions.

## Non-negotiable principles

- Never fabricate match events, statistics, evidence, model responses or tool calls.
- **No future leakage.** Every agent-facing query is bounded by the replay clock, and that bound is enforced in the tool layer, never trusted to the prompt.
- Every ledger item has a kind: `observation` | `hypothesis` | `recommendation` | `fact`. Never blur them in UI or prompts.
- Never infer causation from correlation alone (e.g. a sub followed by a goal is timing, not proof).
- Every number shown or claimed comes from a deterministic calculation (ClickHouse SQL) or the source data, and cites the tool call that produced it.
- The model must be able to disagree with the user's premise and withdraw its own earlier conclusions. Withdrawals stay visible in the ledger history.
- Label data honestly: "Historical replay: StatsBomb open data, UEFA Euro 2024 Final". Label any synthetic or test data as synthetic.
- Credentials stay server-side (`.env.local`, route handlers only). Never commit secrets.
- Out of scope: auth, payments, complex infra, unrelated features.
- Working functionality beats architectural perfection.

## Stack

- Next.js App Router + TypeScript + Tailwind + shadcn/ui. One app, no separate backend.
- Anthropic TypeScript SDK (`@anthropic-ai/sdk`), Messages API with a manual tool-use loop in a route handler, streamed to the UI over SSE. Model `claude-opus-5-5`, adaptive thinking (it can't be turned off on this model). Forced `tool_choice` (`any`/`tool`) returns a 400 on Opus 5.5: use `auto`.
- ClickHouse (`@clickhouse/client`) for events, rolling-window metrics, the ledger and the agent trace. Local Docker is the tested setup (ClickHouse Cloud was not provided; the user is confirming eligibility with the organisers).
- Langfuse (`@langfuse/tracing` + `@langfuse/otel`, OpenTelemetry) for investigation traces and scores. Keys in `.env.local` only; never sent to the browser.
- Data: StatsBomb open data (events, lineups, 360 freeze frames). Non-commercial research licence: credit StatsBomb in the UI.

## Conventions

- Tools return JSON with an `id`; ledger evidence references those ids.
- Ledger is append-only: status changes are new rows (`created` → `reinforced` / `revised` / `withdrawn`).
- Keep IMPLEMENTATION.md's checklist current after each iteration.

## Data conventions

- Local ClickHouse: Docker container `touchline-ch` (port 8123, db `touchline`); restart with `docker start touchline-ch`. Load or reload a match with `pnpm ingest [match_id comp_id season_id]` (idempotent; source JSON is cached in `data/statsbomb/`).
- Tables: `matches`, `events`, `freeze_frames`, `frame_areas`, `lineups` (schema in `db/schema.sql`). Shared client in `src/lib/clickhouse.ts` (server-only).
- **Clock:** gate and window on `t` (monotonic seconds of play), never on `minute`. StatsBomb minutes overlap: first-half stoppage time (45–47) and the second half (from 45) share minute values.
- **Coordinates:** 120×80, and each event's x/y is in the acting team's own attacking direction (left→right). To draw both teams on one pitch, mirror the away team: `x' = 120 − x`, `y' = 80 − y`.
- Pass `outcome` is `Complete` when StatsBomb gives none; `shot_xg` is StatsBomb's xG.
- Metrics and detection live in `src/lib/metrics.ts` and `src/lib/detect.ts`; every function takes the clock and reads nothing after it. After changing either, run `pnpm check:detect` (leakage invariant) and `pnpm tune` (window deltas).
- Scripts that import `src/lib/*` need `tsx --conditions=react-server` because of `server-only`.
- Next.js 16 has Cache Components on: don't add `export const dynamic` to routes.

- Materialised view `team_buckets_5m_mv` (refreshable) → `team_buckets_5m`: whole-match aggregates, so every reader must filter `bucket_end <= clock`. `event_docs.doc` is native JSON; filter `t <= clock` there too. `pnpm ingest` repopulates both.
- Security findings (session IDs from the client, no auth on API routes) are documented in IMPLEMENTATION.md and must be fixed before any public deployment. Run localhost-only.

## Agent conventions

- Fast mode (effort low, 6 analytical tool calls) is the demo default; medium effort remains available.
- Loop: `src/lib/agent.ts` (system prompt, brief, SSE events). Tools: `src/lib/tools.ts`. Ledger: `src/lib/ledger.ts`.
- The model never sets the clock; tools clamp every window to it. Ledger reads hide versions written after the clock.
- Ledger writes go through the number guard; don't bypass it. Briefings get a number audit shown in the UI.
- Smoke test: `python3 -I scripts/run-investigation.py <t> <since_t> <session> ["question"]` against `pnpm dev`.

@AGENTS.md

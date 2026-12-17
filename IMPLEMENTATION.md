# Implementation status

**Final status · 17 Dec 2026, ~17:22 GMT. Feature freeze in effect** (product features frozen; only Langfuse evaluator/alert verification remains). Deadline 18:00 GMT. Localhost-only prototype.

**Mandatory sponsor priorities (from 16:20):** Anthropic = intelligence, ClickHouse = analytical memory, Langfuse = accountability. Order: (1) command centre UI, (2) autonomous investigation and reassessment, (3) Langfuse tracing verified in the dashboard, (4) ClickHouse Inspector and evidence inspection (Cloud not provided: local Docker, eligibility being confirmed by Oli), (5) monitoring and focused analytical fixes, (6) latency, (7) rehearse the sponsor demo.
Demo match: **UEFA Euro 2024 Final, Spain 2–1 England** (StatsBomb `match_id 3943043`).

| Stage | Status |
|---|---|
| 0. Unblock (credentials, ClickHouse, git) | Done |
| 1. Data | Done |
| 2. Replay clock and detection (Observe) | Done |
| 3. Agent (Investigate, Recommend, Reassess) | Done |
| 4. Command centre UI | **Working** (16:35): replay, autonomous mode, live trace, ledger with history, evidence pitch, ask box, observability, ClickHouse Inspector |
| 5. Ship | Pushed to GitHub at each checkpoint; final submission by Oli |
| E. Langfuse accountability (P0) | Tracing and deterministic scores verified. **LLM-as-a-judge evaluators created via the Langfuse API and producing scores** (several 0 scores lack reasoning and need checking in the evaluator logs). **Alerts: no public API; manual dashboard setup** |
| F. ClickHouse showcase (P0) | **Working**: refreshable materialised view + Tactical Momentum chart, native JSON explorer, Inspector (counts, `system.query_log`, MV status), evidence drill-down, 360 freeze frames. Cloud not provided; local Docker |
| G. Sponsor demonstration | Rehearsed in a fresh session (17:14); two-minute script in `DEMO.md`; submission text in `SUBMISSION.md` |

## Checkpoint 3 (17:15): ClickHouse showcase, evaluation scores, Fast mode

**ClickHouse (feedback from the ClickHouse team)**
- **Materialised view:** refreshable MV `team_buckets_5m_mv` (`REFRESH EVERY 1 MINUTE TO team_buckets_5m`), aggregating `events` with GROUP BY match, team and 5-minute bucket: passes, completed passes, final-third passes, progressive actions, shots, xG, goals, pressures, opp-half pressures, high regains. Each refresh replaces the target atomically; `pnpm ingest` refreshes it. Verified: 0 mismatched rows against the same aggregation over raw events; 40 rows (915 passes, 25 shots, xG 2.52) before and after re-ingest (no duplicates). Status from `system.view_refreshes` in the Inspector.
- **Tactical Momentum chart** (`src/app/momentum.tsx`, `/api/momentum`): field tilt, opp-half pressures, xG per 5 min, cumulative xG; both teams; match-time axis; cursor; half-time line; markers where ledger entries were created or reassessed. Plots only buckets with `bucket_end <= cursor` from the MV (≈14 ms); the in-progress bucket is computed from raw events bounded by the cursor.
- **Native JSON:** `event_docs.doc` (ClickHouse `JSON` type, 3,304 StatsBomb documents) with nested-path GROUP BY / filters on attributes not normalised into `events`: pass body part by team, shot technique / body part / first-time (e.g. Le Normand's first-time overhead kick). Shown in the Inspector's Event detail explorer with SQL, ms and rows read (18–52 ms). `events.raw` and all existing consumers unchanged.
- **Replay boundary for the new queries:** checked at t = 0, 299, 300, 1650, 2822.7, 3000, 4351, end: no MV bucket ends after the cursor, the partial bucket ends at the cursor, JSON queries filter `t <= cursor`. PASSED.

**Langfuse evaluations**
- Deterministic scores on every trace (only when computed): `numerical_traceability`, `evidence_reference_validity`, `temporal_integrity` (runtime check of every time-bounded ClickHouse query against the replay clock; 9–19 checks per run, 0 violations so far), `validation_rejections`, `tool_success_rate`, plus `reassessment_verdict` / `later_reassessment`.
- LLM-as-a-judge (`evidence_faithfulness`, `causal_discipline`, `reassessment_quality`) and alerts are **configured by Oli in the Langfuse dashboard** (instructions given 17:00); `ledger.write` and `reassessment` observations carry the cited evidence and earlier assessment as evaluator input. Arrival of judge scores and alert configuration not yet verified.
- Agent Quality panel shows the deterministic scores and the judge scores (pending until they arrive, read via `/api/quality`).

**Analytical accountability**
- Monitoring criteria recorded with each entry and fed into later reassessments; `inconclusive` verdict; detector skips windows that mix halves (31 → 22 observations); rewind moves the autonomous cursor back; `?session=` opens a saved session (contingency).

**Performance (same 20:00 → 25:00 sequence, fresh sessions, traced)**

| Config | 20:00 | 25:00 reassessment | Tool calls | Deterministic scores | Depth |
|---|---|---|---|---|---|
| Medium effort | 38 s | 36 s | 8 / 9 | all 1.0 | 2 alternatives, 5–6 evidence refs per entry |
| **Fast (default): low effort, 6-call budget** | **21 s** | **16 s** | 3 / 4 | all 1.0 | 1 alternative, 3 evidence refs |

Fast keeps the demo arc (detect → hypothesis → revised at 25:00); untick **Fast** for deeper analysis.

**Checks (17:13):** tsc 0 errors, eslint 0 problems, `check:detect` passes, production build succeeds, re-ingest verified.

**Final rehearsal (17:14, session `demo-final-1`, browser):** autonomous Fast runs at 20:00 (16.5 s), 25:00 (22.5 s, reinforced the 20:00 hypothesis) and 35:00 (21.3 s); all exported to Langfuse with deterministic scores; Tactical Momentum markers, monitoring criteria and per-version trace links visible. Judge scores and alerts: awaiting Oli's dashboard setup, then to be verified.

## Langfuse verification (16:52, Langfuse Cloud EU, project "Touchline")

Verified through the Langfuse public API (`/api/public/v2/observations`, `/api/public/v3/scores`; the v1 trace and v2 score endpoints were removed by Langfuse Cloud on 2026-11-16):
- Session `lf-verify-1`, three real investigations: 25:00 (trace `f93d35ef…`, 53 observations), 55:57 reassessment (`36bb5dd9…`, 49), and a manual question (`9329bfad…`, 43). Observation types: AGENT root, GENERATION per Claude call (model, usage incl. cache read/write, cost computed by Langfuse), TOOL per tool call, RETRIEVER per ClickHouse query, GUARDRAIL per evidence check, SPAN for ledger writes and the briefing.
- Cross-investigation link: the 55:57 run withdrew `L-9776-2` and revised `L-9776-1`; the original trace now carries `later_reassessment` scores (revised, withdrawn), the reassessment trace carries `reassessment_verdict` scores, and its metadata lists the preceding runs and traces.
- Scores per trace: `briefing_numeric_audit_coverage`, `evidence_guard_rejections`, `tool_success_rate`.
- Langfuse surfaced two real issues, both fixed: duplicate generations (the Anthropic SDK emits its own OpenTelemetry spans; now only Langfuse observations are exported) and a `pass_network` SQL alias bug (logged as a tool WARNING, 0.91 tool success rate on the first trace).
- Degraded mode verified earlier: with no keys the UI shows "off (degraded)" and investigations complete.
- Config note: `LANGFUSE_PUBLIC_KEY` should be the `pk-lf-…` key; the code ignores an invalid `LANGFUSE_PROJECT_ID` and resolves the project from the API.

## Checkpoint 2 progress (16:35)

- **UI** (`src/app/command-centre.tsx`, `src/app/pitch.tsx`): header with score, clock and provenance; replay controls with jumps; Autonomous mode (pauses at each new observation or goal, investigates, resumes); Fast (low effort) toggle; Investigate now / Reassess ledger / Ask; data feed with FACT / OBSERVATION badges; event stream; evidence pitch (live events, zone grids, pass networks, event lists, 360 freeze frames); last-10-minute metric bars; live investigation trace with result ids and latencies; ledger cards with kind, status, confidence, alternatives, trade-offs, evidence chips and per-version trace links; accountability footer per run; ClickHouse Inspector drawer.
- **Verified in the browser (Playwright):** autonomous replay paused at 20:00 and 25:00 and ran two real investigations (30 s and 41 s, 8–9 tool calls, briefing numbers 12/12 and 11/11 traced); the 25:00 run revised the 20:00 hypothesis; clicking a goal fact drew its 360 freeze frame; Langfuse showed the degraded state without breaking anything.
- **Langfuse** (`src/lib/telemetry.ts`, `src/instrumentation.ts`, `src/lib/agent.ts`, `src/lib/tools.ts`, `src/lib/clickhouse.ts`): root `agent` observation per investigation inside `propagateAttributes` (session, tags, metadata); one `generation` per Claude call with model, usage (input, output, cache read, cache write), completion start time and stop reason; one `tool` observation per tool call; a `retriever` per ClickHouse query (SQL, rows, measured ms, server read_rows); a `guardrail` per evidence check (WARNING on rejection); a `span` per ledger write (reassessments carry original/previous run, trace, version and clock); a `briefing` span with the numeric audit; scores (audit coverage, guard rejections, tool success rate, reassessment verdict, and `later_reassessment` on the earlier traces). Flushed after every run with a timeout; failures show as `degraded`, never break the run. Trace ids are stored on ledger versions and `agent_runs`.
- **New APIs:** `/api/inspector`, `/api/evidence`, `/api/freeze`, `/api/telemetry`.
- **Checks:** `tsc` 0 errors, `eslint` 0 problems, `check:detect` passes.

## What works end to end (backend, via API and scripts)

1. `pnpm ingest` downloads one StatsBomb match, loads 5 ClickHouse tables, and verifies row counts against the source.
2. `GET /api/state?t=` returns, for any replay time: score, last 80 events, detected facts and observations, last-10-minute and match-to-date metrics, and a 5-minute series. Reads nothing after `t`.
3. `POST /api/investigate` runs one Claude investigation at time `t` and streams it as SSE: summarised thinking, tool calls and results, ledger writes, final briefing and a number audit.
4. Ledger writes persist in ClickHouse; `GET /api/ledger` returns entries with version history as visible at `t`. Rewinding the clock hides later versions.

## Tests run at this checkpoint (actual results)

| Check | Result |
|---|---|
| `tsc --noEmit` | 0 errors |
| `eslint .` | 0 problems (exit 0) |
| `pnpm build` (production) | Succeeds; routes `/`, `/api/state`, `/api/ledger`, `/api/investigate` |
| Ingest row counts vs source JSON | events 3,304 · freeze-frame players 47,480 · frames 2,882 · lineups 50 · matches 1: all match |
| Data spot checks | Goals Williams 46', Palmer 72', Oyarzabal 85'; xG Spain 1.79, England 0.73; pass completion 87.5% / 78.6% |
| `pnpm check:detect` (leakage invariant) | Pass: detection at clock *c* equals full-match detection truncated at *c*, at 43 clock points. Found and fixed one boundary leak in possession time during development |
| `/api/state` at t = 0, 1500, 2822.7, 4350, end, 99999 | HTTP 200, 20–110 ms; no event or observation after the clock in any response; score correct at each time; t beyond the end is clamped |
| `/api/ledger` rewind | Session `test-1` at t=3480: 5 entries (up to v3). At t=1600: 2 entries at v1 only |
| Live agent run, 25:00 | 36 s, 9 tool calls, 1 hypothesis + 1 recommendation written |
| Live agent run, 55:57, same session | 65 s, 14 tool calls; reinforced one entry, revised another; 3 ledger writes rejected by the number guard for uncited numbers, which the agent then corrected by citing the right result; questioned a detector observation that straddled half-time |
| Live agent run, false-premise question ("Why has England's high press taken over…") | 28 s, 8 tool calls; rejected the premise with evidence; briefing audit 7/7 numbers traced |

No unit-test framework is set up; the checks above are scripts and manual API calls.

## Architecture and integrations

- **Next.js 16.5 App Router + TypeScript**, Tailwind 4, shadcn/ui (components installed, not yet used). One app; route handlers are the backend.
- **ClickHouse 26.11**, local Docker container `touchline-ch`, via `@clickhouse/client`. Tables: `matches`, `events`, `freeze_frames`, `frame_areas`, `lineups` (data); `ledger` (append-only, session-scoped); `agent_steps`, `agent_runs` (agent trace). Metrics are SQL aggregations with a window function for possession time.
- **Anthropic TypeScript SDK 1.21**, `claude-opus-5-5`, Messages API with a manual tool loop (`client.beta.messages.stream`), adaptive thinking with summarised display, effort `medium`, automatic prompt caching, server-side refusal fallback (`fallbacks: "default"`). Credentials: local `ant auth login` profile; nothing in the repo.
- **Clock safety:** the model never chooses the clock. Tools clamp every window to it in code; ledger reads hide versions written after it.
- **Number guard:** a ledger write is rejected unless every number in it appears in a result it cites. The final briefing is audited the same way and flagged, not blocked.
- **Langfuse:** not integrated.

Key files: `src/lib/{metrics,detect,tools,agent,ledger,match,clickhouse}.ts`, `src/app/api/*/route.ts`, `db/schema.sql`, `scripts/`.

## Outstanding

- [ ] **Command centre UI (step 4):** replay clock and controls, event stream, pitch with evidence overlays from tool results, ledger panel with kind badges and version history, live investigation trace, "Investigate this" box, provenance label, audit badge.
- [ ] Automatic investigation at detector checkpoints during replay (currently triggered by an API call).
- [ ] Langfuse tracing (optional; ClickHouse already holds a full trace).
- [ ] ClickHouse Cloud (optional; environment change only).
- [ ] Demo rehearsal and submission.

## Known bugs, limitations and technical debt

- **Model prior knowledge:** Opus may know how this real match ended. The prompt forbids using it but cannot guarantee it. One run recommended bringing on Watkins, which England did in reality; we can't tell whether that came from the data or from memory.
- **Latency:** 28–65 s per investigation, so the demo replay must pause or move slowly while the agent works.
- **Detector:** thresholds were tuned on this one match. Its 10-minute windows can straddle half-time, which can produce misleading observations (the agent caught one). Defensive-height metric is noisy. PPDA was dropped as too noisy for 10-minute windows.
- **Number guard limits:** it checks that a number exists in a cited result, not that it is attached to the right metric; integers ≤ 12 and minute marks (70') are exempt; matching allows rounding, so a coincidental match is possible.
- **Possession share** is approximated from gaps between events (capped at 15 s), not from tracking data.
- **Bench list** in `match_context` comes from the StatsBomb lineup file (the matchday squad), with no availability information.
- **Security (automated reviews, all MEDIUM, open; by decision not fixed during the hackathon; run localhost-only; MANDATORY before any public deployment):**
  1. *Broken access control / IDOR*, `src/app/api/ledger/route.ts`: the session comes from the `session` query parameter, so anyone who knows or guesses a session ID can read that session's ledger. Fix: issue session IDs on the server in a random httpOnly cookie and derive the session from it.
  2. *Missing authentication / cross-session write via the agent*, `src/app/api/investigate/route.ts`: anyone who can reach the server can start investigations (spending Claude credits, roughly $0.10–0.20 per run) and write to any session's ledger via `session_id`; raw error messages are returned to the client. Fix: server-issued session cookie, a shared demo token and rate limit on this route, generic client errors with details logged on the server.
  3. *Session fixation*, `src/app/command-centre.tsx`: `?session=` (added for the contingency demo run) overrides the stored session for that page load. Fix: server-issued sessions; confirm before switching.
  - User authentication is out of scope by design (see CLAUDE.md), so the planned mitigation is session cookies, a demo token and rate limiting, not user accounts.
- **Trace logging** to `agent_steps` / `agent_runs` is fire-and-forget; insert errors are swallowed.
- **Credentials:** the `ant` sign-in token expires at 23:36 GMT; a deployed URL would need `ANTHROPIC_API_KEY`.
- `pnpm-workspace.yaml` contains a pnpm 11 `allowBuilds` placeholder for esbuild; a fresh `pnpm install` may prompt to approve it.
- Only one match is loaded; ingest accepts other StatsBomb matches, but detector thresholds would need retuning.

## Langfuse LLM-as-a-judge (17:27)

- LLM connection: Anthropic (added by Oli), visible via `GET /api/public/llm-connections`.
- Created via the public API with `scripts/langfuse-evaluators.py` (idempotent by name; no evaluators or rules existed before): `evidence_faithfulness` and `causal_discipline` (observation rules on `ledger.write`), `reassessment_quality` (rule on `reassessment`), NUMERIC 0–1, model `claude-sonnet-5-5`, mapping `{{input}}`/`{{output}}` to the observation input (cited evidence with ClickHouse excerpts, earlier assessment) and output (the entry or verdict). All rules enabled, sampling 100%.
- Langfuse has **no public API to run evaluators on existing observations**; rules score new observations. A fresh Fast sequence in session `demo-judged-1` ([20:00](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/b938cc5696d14990bef77b22128d6875), [25:00 reassessment](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/51bb1f2119f47db0871ab19e82f06a38)) produced genuine `EVAL` scores within a minute: `causal_discipline` 0.72 (with reasoning: hypothesis framing good, but "a decision" implies intent event data cannot show), `reassessment_quality` 0.55, and `evidence_faithfulness` 0 / `causal_discipline` 0 on several observations **with no reasoning returned**. Those zeros may be failed or degenerate evaluations; they have not been diagnosed (evaluator execution logs are only visible in the dashboard) and should not be presented as quality verdicts.
- Touchline's Agent Quality panel reads these scores through `/api/quality` (verified: returns the `EVAL` scores for the 25:00 trace).
- Alerts: the OpenAPI spec has no alert/monitor endpoints, so alerts require manual dashboard setup (steps in DEMO.md). Not verified as configured.

## Final verification (17:20)

- Saved sessions intact: `demo-final-1` (hypothesis `L-799e-1` created 20:00 → reinforced 25:00 → withdrawn 35:00; `L-2787-1` revised at 35:00), `perf-low-1`, `lf-verify-1`.
- All 50 evidence references across these sessions resolve to stored ClickHouse results (`/api/evidence`); every ledger version's `trace_id` exists in Langfuse (22–53 observations each).
- Rewind: `demo-final-1` at t=1300 shows only v1 of `L-799e-1`. Reset: a new session returns an empty ledger.
- Measured tool latencies across saved sessions: 11–186 ms. Fast investigations 16–22 s.
- Not observed: number-guard rejections in a Langfuse-traced run (0 in 10 traced runs; rejections occurred only in early untraced runs). Langfuse unreachable-at-runtime path not exercised (keys-absent path verified).

## Demo readiness

**Ready for a localhost demo.** Use the pre-run session `demo-final-1` and a single live Fast question (about 20 s); see DEMO.md. Risks: venue network (Claude and Langfuse calls), a live answer differing from rehearsal, and LLM-as-a-judge scores depending on dashboard setup. If Claude is unreachable, the saved sessions still show the full detect → investigate → reassess story with evidence and trace links.

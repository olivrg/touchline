# Touchline: sponsor demonstration

**Every decision deserves a second look.** Football's tactical VAR: Touchline follows a match replay, notices what changed, has Claude investigate competing explanations, records evidence-backed conclusions, and later checks whether they still hold.

Data: StatsBomb open data, UEFA Euro 2024 Final (Spain v England), replayed historically. Not live data. Runs on localhost only.

## What each sponsor does

- **Anthropic: intelligence.** `claude-opus-5-5` runs its own investigation loop with real tool calls: it chooses analytical tools, tests competing hypotheses, writes hypotheses and recommendations with monitoring criteria and trade-offs, and later reinforces, revises, withdraws or marks them inconclusive. It rejects a question's premise when the data doesn't support it.
- **ClickHouse: analytical memory.** 3,304 events, 2,882 StatsBomb 360 freeze frames (47,480 player positions), a refreshable materialised view (`team_buckets_5m_mv`, GROUP BY team and 5-minute bucket) behind the Tactical Momentum chart, native JSON (`event_docs.doc`) for nested StatsBomb attributes, the append-only decision ledger and the full agent trace. Measured tool calls: 11–186 ms. No query reads past the replay clock (runtime-checked on every investigation query).
- **Langfuse: accountability.** Each investigation is one agent trace: every Claude generation (tokens, cache, cost), every tool call, every ClickHouse query, every numerical evidence check, every ledger write and the final briefing, plus five deterministic scores. Investigations share a Langfuse session; a reassessment's metadata names the earlier runs and traces, and the earlier trace receives a `later_reassessment` score.

## Before the judges arrive

1. `docker start touchline-ch` and `pnpm dev`; open `http://localhost:3000/?session=demo-final-1`.
2. Check the header shows **Langfuse: tracing**. If it says off or degraded, the demo still works; skip the Langfuse step.
3. Fallback sessions if anything is wrong: `?session=perf-low-1`, `?session=lf-verify-1`. **New session** gives an empty ledger.

## Two-minute sequence (one live investigation, about 20 s)

Uses the pre-run session `demo-final-1`, recorded at 17:14 in Fast mode from kick-off with Autonomous on.

1. **0:00 Pitch.** "Football's tactical VAR. Claude watches the match through ClickHouse and keeps a decision ledger. Every conclusion is traceable." Jump to **20:00**.
2. **0:15 Observe.** Point at the data feed: deterministic OBSERVATIONs ("England field tilt rose 10% → 41%"), labelled as statistical changes, not explanations.
3. **0:25 Investigate and record.** Ledger: hypothesis `L-799e-1` written at 20:00 with tested alternatives and monitoring criteria. Click an evidence chip: the pitch draws the ClickHouse result, and the panel separates *Claude's interpretation* from *deterministic data*.
4. **0:45 Reassess.** Jump to **40:00**. The same entry shows v2 **reinforced** at 25:00 and v3 **withdrawn** at 35:00, each with its reason and its own trace link. Tactical Momentum (materialised view) shows the field-tilt swings with markers where Claude stepped in.
5. **1:05 Live.** Ask: *"Why has England's press taken over the game?"* Fast mode answers in about 20 s with live tool calls; Claude checks the premise against the data. While it runs, open the **ClickHouse Inspector**: row counts, `system.query_log` timings, materialised-view refresh status, and the native-JSON event explorer with its SQL.
6. **1:35 Langfuse.** (Judge scores for the live run appear in the Agent Quality panel about a minute later.) Click **Inspect investigation trace ↗** (or a ledger version's trace link): agent tree, generations with tokens and cost, tool calls, ClickHouse retrievals, evidence checks, ledger writes, and scores. The Agent Quality panel shows numerical_traceability, evidence_reference_validity, temporal_integrity, validation_rejections and tool_success_rate for the live run.
7. **1:55 Close.** "Anthropic thinks, ClickHouse remembers, Langfuse keeps it honest."

## Alerts (manual, Langfuse dashboard)

Langfuse alerts have no public API. In Langfuse: **Alerts → New Alert** (Hobby plan allows 2):
1. *Temporal integrity:* Data source **Scores (numeric)**, filter score name = `temporal_integrity`, metric **avg**, operator **<**, threshold **1**, window **1 hour** → Save.
2. *Investigation latency:* Data source **Observations**, filter observation name = `touchline.investigation`, metric **p95 latency**, operator **>**, threshold **45000** ms, window **1 hour** → Save.
(On a paid plan add `numerical_traceability` avg < 1, `evidence_faithfulness` avg < 0.8 and `reassessment_quality` avg < 0.8, window 1 day.)

## Verified results

- **Rehearsal `demo-final-1` (17:14, browser, Fast mode):** autonomous pauses at 20:00 ([trace](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/cb8f8eff87868231e6e5b1555e39ec7e), 16.5 s, 3 tool calls), 25:00 ([trace](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/6289555500bc71e5335b2aa2af04bb39), 22.5 s, reinforced `L-799e-1`) and 35:00 (21.3 s, withdrew `L-799e-1`, revised `L-2787-1`). Briefing numbers 10/10 traced. [Session](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/sessions/demo-final-1).
- **Session `lf-verify-1` (medium effort):** [25:00 investigation](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/f93d35ef6c0ba767026ad92e48ec984d) → [55:57 reassessment](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/36bb5dd9dc26212023f7a592427f637b) that withdrew a recommendation and revised a hypothesis; the original trace carries `later_reassessment` scores.
- **Access check (17:20):** all 50 evidence references across the three saved sessions resolve to their stored ClickHouse results; every ledger version's trace exists in Langfuse; rewinding hides later versions; a new session starts empty.
- **Latency:** Fast mode (default) 16–22 s per investigation; medium effort 36–41 s.
- **Premise rejection:** verified in an untraced earlier run ("the data doesn't show England's high press taking over", 7/7 briefing numbers traced). The live question in step 5 is not guaranteed to produce the same answer.

## Honest limits

- Numerical checks are limited: they confirm each number appears in a cited ClickHouse result, not that the claim is correct.
- The number guard rejected ledger writes with uncited numbers in early untraced runs (and the agent corrected them); none of the 10 Langfuse-traced runs triggered a rejection, so guard warnings have not yet been observed in Langfuse.
- LLM-as-a-judge: three evaluators (`evidence_faithfulness`, `causal_discipline`, `reassessment_quality`) were created via the Langfuse API and produce genuine scores on new runs within about a minute (e.g. [25:00 reassessment trace](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/51bb1f2119f47db0871ab19e82f06a38): reassessment_quality 0.55). Several scores came back as 0 with no reasoning and have not been diagnosed: show the evaluator and its reasoned scores, not the zeros, as quality evidence.
- Alerts are configured manually in the Langfuse dashboard (no public API); only claim alerts that are visible as active there.
- The model may know how this real match ended; the prompt forbids using that knowledge but cannot guarantee it.
- Event data only: no tracking, fitness or injury data. Detector thresholds were tuned on this match.
- Local prototype: no authentication, sessions chosen by the browser. Not for public deployment (see README).

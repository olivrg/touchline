# Touchline: sponsor demonstration

**Every decision deserves a second look.** Football's tactical VAR: it watches the match, notices what changed, investigates competing explanations, recommends, and later checks whether it was right.

Data: StatsBomb open data, UEFA Euro 2024 Final (Spain v England), replayed historically. Not live.

## What each sponsor does

- **Anthropic: intelligence.** `claude-opus-5-5` runs its own investigation loop: picks analytical tools, tests competing hypotheses, writes hypotheses and recommendations with trade-offs, and later reinforces, revises or withdraws them. It pushes back when a question's premise isn't supported by the data.
- **ClickHouse: analytical memory.** A refreshable materialised view (`team_buckets_5m_mv`, GROUP BY team and 5-minute bucket) powers the Tactical Momentum chart; native JSON (`event_docs.doc`) answers nested StatsBomb questions such as pass body parts and shot technique; 3,304 match events, 2,882 StatsBomb 360 freeze frames (47,480 player observations), clock-bounded window metrics, spatial zone grids, pass networks, the append-only decision ledger, and the full agent trace. Every tool call is a ClickHouse query returning in tens of milliseconds, and no query can read past the replay clock.
- **Langfuse: accountability.** Each investigation is one agent trace: every Claude generation (model, tokens, cache use), every tool call, every ClickHouse query, every numerical evidence check (rejections recorded as warnings), every ledger write, and the final briefing. Investigations share a Langfuse session; a reassessment carries the entry, its previous and original versions and their traces in metadata, and the original trace receives a `later_reassessment` score.

## Two-minute path

1. **Observe.** Fresh session (`New session`), `Kick-off`, Autonomous on, speed ×240, `Play`. At 20:00 Touchline pauses itself: the data feed shows deterministic OBSERVATIONs (labelled as statistical changes, not explanations).
2. **Investigate.** Claude's tool calls stream into the Investigate panel, each with its ClickHouse result id (R1, R2…) and measured latency. Its reasoning summary shows the competing explanations it is testing.
3. **Evidence.** In the ledger, click an evidence chip (e.g. a `zone_map` result): the pitch draws the actual ClickHouse result; the panel separates *Claude's interpretation* from *deterministic data*.
4. **Recommend.** The ledger entry shows kind, confidence, tested alternatives and trade-offs.
5. **Reassess.** Jump to `57:57`, press `Investigate now` (or `Reassess ledger`). The entry gains v2 (reinforced / revised / withdrawn) with the reason; each version links to its own trace.
6. **Challenge it.** Ask: *"Why has England's high press taken over the game since half-time?"* Claude checks the premise and says the data doesn't support it.
7. **ClickHouse.** Point at Tactical Momentum (materialised view, ~14 ms, only buckets before the cursor; investigation markers show where Claude stepped in). Open the Inspector: real row counts, `system.query_log` timings, MV status (last refresh), and the native-JSON event explorer with its SQL.
8. **Langfuse.** `Inspect investigation trace ↗`: the agent tree, generations with token usage, ClickHouse retrievals, `evidence-number-guard` warnings when a ledger write was rejected and then corrected, scores, and the session view linking the original assessment to its reassessment.

Measured: Fast mode (default) investigations take 16–21 s; medium effort 36–41 s. Verified traces (session `lf-verify-1`): [25:00 investigation](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/f93d35ef6c0ba767026ad92e48ec984d), [55:57 reassessment](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/36bb5dd9dc26212023f7a592427f637b) (withdrew one entry, revised another).

**Final rehearsal (17:14, fresh session `demo-final-1`, Fast mode, autonomous ×240 from kick-off):** paused itself at 20:00 → [investigation, 16.5 s, 3 tool calls](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/cb8f8eff87868231e6e5b1555e39ec7e); paused at 25:00 → [investigation + reassessment, 22.5 s, 5 tool calls](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/traces/6289555500bc71e5335b2aa2af04bb39) that **reinforced** the 20:00 hypothesis against its monitoring criteria; 35:00 → 21.3 s. All exported to Langfuse with the five deterministic scores (numerical_traceability, evidence_reference_validity, temporal_integrity, validation_rejections, tool_success_rate) and reassessment_verdict / later_reassessment; briefing numbers 10/10 traced. [Session view](https://cloud.langfuse.com/project/cmxrsf5y40285ad0jr7rcvkgp/sessions/demo-final-1). LLM-as-a-judge scores: pending Langfuse evaluator setup.

Contingency: open `localhost:3000/?session=demo-final-1` (this rehearsal), `?session=perf-low-1` (saved Fast-mode run, 20:00 hypothesis revised at 25:00) or `?session=lf-verify-1` (traced 25:00 → 55:57 sequence).

Even in Fast mode, an autonomous step takes 16–21 s, so for a two-minute slot, run steps 1–5 shortly before the judges arrive and show their traces, then do step 6 live (about 30 s).

## Honest limits

- Numerical checks are limited: they confirm each number appears in a cited ClickHouse result, not that the claim is correct.
- The model may know how this real match ended; the prompt forbids using that knowledge but cannot guarantee it.
- Event data only: no tracking, fitness or injury data.

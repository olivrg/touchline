# Touchline: submission

**Every decision deserves a second look.**

Touchline is football's tactical VAR: an autonomous analyst that follows a match, notices what changed, has Claude investigate competing explanations, records evidence-backed hypotheses and recommendations in a decision ledger, and later checks whether they still hold: reinforcing, revising, withdrawing or marking them inconclusive. It is a tactical command centre, not a chatbot.

Demo data: the UEFA Euro 2024 Final (Spain v England), StatsBomb open data from the hack kit, replayed historically.

## How it works

1. **Observe.** Deterministic SQL detectors compare each 10 minutes of play with the previous 10 and flag material changes in territory, pressing, passing and chance quality. Goals, substitutions and cards arrive as facts.
2. **Investigate.** Claude (`claude-opus-5-5`, manual tool loop) chooses its own tools (window comparisons, zone maps, pass networks, player involvement, events, 360 freeze frames) and tests competing explanations.
3. **Recommend.** It writes ledger entries with cited evidence, tested alternatives, trade-offs and monitoring criteria. A guard rejects any ledger write containing a number not found in the cited results.
4. **Reassess.** As the replay advances, Claude re-tests open entries against their criteria. Every version, and the trace that produced it, stays visible.

The agent can never see the future: every query is bounded by the replay clock and checked at runtime.

## Sponsors

- **Anthropic: intelligence.** Claude does the investigating, reasoning, recommending and self-correction, through real tool calls shown live, and pushes back on unsupported premises.
- **ClickHouse: analytical memory.** Events, 360 freeze frames, clock-bounded window metrics (aggregation, GROUP BY, filtering, window functions), a refreshable materialised view powering the Tactical Momentum time series, native JSON queries over StatsBomb documents, the append-only ledger and the agent trace. Tool queries take 11–186 ms.
- **Langfuse: accountability.** One agent trace per investigation with nested generations, tool calls, ClickHouse retrievals, evidence checks and ledger writes; sessions; deterministic scores (numerical traceability, evidence-reference validity, temporal integrity, validation rejections, tool success rate); cross-trace links from each reassessment to the assessment it judged; LLM-as-a-judge evaluators and alerts configured in Langfuse.

## Verified

- Autonomous sequence in a fresh session: a hypothesis created at 20:00, reinforced at 25:00, withdrawn at 35:00; Fast mode 16–22 s per investigation.
- Leakage check: live detection equals hindsight detection truncated at the clock (43 clock points); new dashboard and JSON queries respect the cursor.
- Materialised view equals the raw-event aggregation (0 mismatches); re-ingest causes no duplicates.

Repository: https://github.com/olivrg/touchline. Local prototype (localhost only, no authentication); see README for limitations.

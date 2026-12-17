# Touchline: sponsor demonstration

**Every decision deserves a second look.** Football's tactical VAR: it watches the match, notices what changed, investigates competing explanations, recommends, and later checks whether it was right.

Data: StatsBomb open data, UEFA Euro 2024 Final (Spain v England), replayed historically. Not live.

## What each sponsor does

- **Anthropic: intelligence.** `claude-opus-5-5` runs its own investigation loop: picks analytical tools, tests competing hypotheses, writes hypotheses and recommendations with trade-offs, and later reinforces, revises or withdraws them. It pushes back when a question's premise isn't supported by the data.
- **ClickHouse: analytical memory.** 3,304 match events, 2,882 StatsBomb 360 freeze frames (47,480 player observations), clock-bounded window metrics, spatial zone grids, pass networks, the append-only decision ledger, and the full agent trace. Every tool call is a ClickHouse query returning in tens of milliseconds, and no query can read past the replay clock.
- **Langfuse: accountability.** Each investigation is one agent trace: every Claude generation (model, tokens, cache use), every tool call, every ClickHouse query, every numerical evidence check (rejections recorded as warnings), every ledger write, and the final briefing. Investigations share a Langfuse session; a reassessment carries the entry, its previous and original versions and their traces in metadata, and the original trace receives a `later_reassessment` score.

## Two-minute path

1. **Observe.** Fresh session (`New session`), `Kick-off`, Autonomous on, speed ×240, `Play`. At 20:00 Touchline pauses itself: the data feed shows deterministic OBSERVATIONs (labelled as statistical changes, not explanations).
2. **Investigate.** Claude's tool calls stream into the Investigate panel, each with its ClickHouse result id (R1, R2…) and measured latency. Its reasoning summary shows the competing explanations it is testing.
3. **Evidence.** In the ledger, click an evidence chip (e.g. a `zone_map` result): the pitch draws the actual ClickHouse result; the panel separates *Claude's interpretation* from *deterministic data*.
4. **Recommend.** The ledger entry shows kind, confidence, tested alternatives and trade-offs.
5. **Reassess.** Jump to `57:57`, press `Investigate now` (or `Reassess ledger`). The entry gains v2 (reinforced / revised / withdrawn) with the reason; each version links to its own trace.
6. **Challenge it.** Ask: *"Why has England's high press taken over the game since half-time?"* Claude checks the premise and says the data doesn't support it.
7. **ClickHouse Inspector.** Real row counts, recent queries from `system.query_log` with measured durations, and this session's investigations.
8. **Langfuse.** `Inspect investigation trace ↗`: the agent tree, generations with token usage, ClickHouse retrievals, `evidence-number-guard` warnings when a ledger write was rejected and then corrected, scores, and the session view linking the original assessment to its reassessment.

Investigations take 30–65 s, so for a two-minute slot, run steps 1–5 shortly before the judges arrive and show their traces, then do step 6 live (about 30 s).

## Honest limits

- Numerical checks are limited: they confirm each number appears in a cited ClickHouse result, not that the claim is correct.
- The model may know how this real match ended; the prompt forbids using that knowledge but cannot guarantee it.
- Event data only: no tracking, fitness or injury data.

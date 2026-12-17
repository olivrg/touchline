import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessageParam, BetaToolResultBlockParam, BetaToolUseBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { ch } from "./clickhouse";
import { detect, playerNames, type Observation } from "./detect";
import { readLedger, type LedgerEntry, type LedgerVersion } from "./ledger";
import { clockLabel, getMatch } from "./match";
import { METRIC_DEFINITIONS } from "./metrics";
import { auditNumbers, runTool, toolDefinitions, type ToolContext } from "./tools";

export const MODEL = process.env.TOUCHLINE_MODEL ?? "claude-opus-5-5";
const EFFORT = (process.env.TOUCHLINE_EFFORT ?? "medium") as "low" | "medium" | "high";
const MAX_TURNS = 14;

const client = new Anthropic();

const SYSTEM = `You are Touchline, an autonomous tactical analyst: football's tactical VAR. You follow a match through deterministic data tools and keep a decision ledger for the coaching staff of both teams. Every conclusion must be traceable to tool results the staff can inspect.

Each investigation:
1. Orient. Read the brief. Call match_context when shape, personnel or the bench matters.
2. Investigate. Choose your own tools. For any shift worth explaining, set out at least two competing explanations and test them: compare_windows to size the change, zone_map to see where it happened, player_involvement and pass_network to see who drove or lost it, list_events and freeze_frame for specifics. Run independent calls in parallel. Aim for 3-8 tool calls; stop once the evidence settles the question or clearly cannot.
3. Record. Write hypotheses and recommendations with record_entry. A recommendation is a concrete intervention (a substitution from the available bench, a role or shape change, a pressing or build-up adjustment) with its trade-offs.
4. Reassess. For every open ledger entry the new evidence bears on, call reassess_entry to reinforce, revise or withdraw it. Withdraw without hesitation when the data has moved against an entry, and say why.
5. Finish with a briefing for the staff: under 120 words of plain text, no headings or markdown. Say what changed, what you concluded and how sure you are, what you would do, and what remains uncertain.

Non-negotiable rules:
- Numbers. Every number you state must come from a tool result or an observation in the brief. Never estimate, extrapolate or do arithmetic in your head; if you need a number, get it from a tool. Ledger writes containing numbers that are not in the cited results are rejected.
- Time. You can see only up to the current clock. Treat the match as live and its outcome as unknown. Do not use outside knowledge of how this match or tournament went (scorers, result, later substitutions), and do not speculate about events after the clock.
- Kinds. Observations (statistical changes) and facts (goals, substitutions, cards, shape changes) come from the data feed. You write hypotheses (explanations) and recommendations (interventions). Never present a hypothesis as fact.
- Causation. Timing is not cause. A substitution followed by a goal or a metric shift is correlation unless the tools show a mechanism, such as the new player's involvement or a shift in where actions happen. Name the mechanism or call it unresolved. Small samples (a few minutes, a handful of events) deserve low confidence.
- Disagreement. If the staff's question assumes something the data does not support, say so directly and show the evidence.
- Scope. The data is event data only: no tracking, fitness, injury or physical data. Do not make claims that need it.

Data notes:
- Source: StatsBomb open event data, replayed historically. Pitch 120 x 80. In every tool, x runs from the acting team's own goal (0) to the opponent's goal (120); y = 0 is that team's left touchline.
- t is seconds of play since kick-off, half-time excluded. Windows are (from_t, to_t]; anything after the clock is cut off by the tools.
- Metric definitions:
${Object.entries(METRIC_DEFINITIONS).map(([k, v]) => `  - ${k}: ${v}`).join("\n")}`;

export type AgentEvent =
  | { type: "run"; run_id: string; t: number; clock: string; trigger: string; items: string[] }
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "turn"; n: number }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; result_id?: string; is_error: boolean; content: unknown; ms: number }
  | { type: "ledger"; entry: LedgerVersion }
  | { type: "done"; run_id: string; stop_reason: string; usage: Usage; final_text: string; ms: number; audit: { checked: number; traced: number; unverified: string[] } }
  | { type: "error"; message: string };

type Usage = { input_tokens: number; output_tokens: number; cache_read_tokens: number; tool_calls: number; turns: number };

function describeItem(o: Observation) {
  if (o.kind === "fact") return `- [${o.id}] ${o.clock} FACT ${o.title}: ${o.detail}`;
  const e = o.evidence!;
  return `- [${o.id}] ${o.clock} OBSERVATION ${o.title} (window ${e.window_label} vs ${e.prev_window_label}; sample ${e.sample.before} → ${e.sample.after} ${e.sample.unit})`;
}

function describeEntry(l: LedgerEntry) {
  const ev = l.payload.evidence.map((e) => `${e.ref}: ${e.claim}`).join(" | ");
  const hist = l.history.map((h) => `${h.status}@${h.clock}`).join(" → ");
  return `- [${l.entry_id}] ${l.kind.toUpperCase()} · ${l.team} · confidence ${l.confidence} · status ${l.status} (${hist})\n  ${l.title}. ${l.statement}\n  Evidence then: ${ev}${l.payload.reason ? `\n  Last reassessment: ${l.payload.reason}` : ""}`;
}

export async function runInvestigation(
  opts: { matchId: number; clock: number; sessionId: string; sinceT: number; question?: string },
  emit: (e: AgentEvent) => void,
) {
  const started = Date.now();
  const m = await getMatch(opts.matchId);
  const clock = Math.max(0, Math.min(opts.clock, m.end_t));
  const teams: [string, string] = [m.home_team, m.away_team];
  const [det, ledger, names] = await Promise.all([
    detect(opts.matchId, clock),
    readLedger(opts.sessionId, opts.matchId, clock),
    playerNames(opts.matchId),
  ]);
  const runId = crypto.randomUUID();
  const fresh = det.observations.filter((o) => o.t > opts.sinceT);
  const goals = Object.fromEntries(teams.map((tm) => [tm, det.observations.filter((o) => o.category === "goal" && o.team === tm).length]));
  const open = ledger.filter((l) => l.status !== "withdrawn");

  const ctx: ToolContext = {
    matchId: opts.matchId, clock, teams, offsets: m.period_offsets, sessionId: opts.sessionId, runId, names,
    observations: new Map(det.observations.map((o) => [o.id, o])),
    ledger, results: new Map(), entryCounter: { n: 0 },
    onLedger: (entry) => emit({ type: "ledger", entry }),
  };

  const half2 = m.period_offsets[1];
  const brief = [
    `## Situation`,
    `Clock: ${clockLabel(clock, m.period_offsets)} (t = ${clock.toFixed(1)} seconds of play). Data exists only up to this moment.`,
    `Match: ${m.home_team} v ${m.away_team}, ${m.competition} ${m.stage}. Managers: ${m.home_manager} (${m.home_team}), ${m.away_manager} (${m.away_team}).`,
    `Score now: ${m.home_team} ${goals[m.home_team]} – ${goals[m.away_team]} ${m.away_team}.`,
    half2 != null && clock >= half2
      ? `Clock reference: the first half ran from t = 0 to t = ${half2.toFixed(1)}; the second half kicked off at t = ${half2.toFixed(1)} (45:00), so second-half minute M starts near t = ${half2.toFixed(1)} + (M − 45) × 60.`
      : `Clock reference: first half, minute M starts at t = M × 60.`,
    ``,
    `## New since the last investigation (t > ${opts.sinceT.toFixed(0)})`,
    fresh.length ? fresh.map(describeItem).join("\n") : "Nothing new from the data feed.",
    ``,
    `## Decision ledger: open entries`,
    open.length ? open.map(describeEntry).join("\n") : "Empty: no hypotheses or recommendations yet.",
    ``,
    `## Task`,
    opts.question
      ? `The staff ask: "${opts.question}"\nCheck the premise against the data before answering; if the data does not support it, say so plainly. Investigate with the tools, record new hypotheses or recommendations only where the answer produces them, and reassess any open entry the evidence bears on.`
      : `Investigate the new items. Decide which matter tactically, test competing explanations with the tools, record hypotheses and, where warranted, a recommendation for either team. Reassess every open entry the new evidence bears on. If nothing material has changed, say so and record nothing.`,
  ].join("\n");

  const trigger = opts.question ? `question: ${opts.question}` : `checkpoint: ${fresh.length} new items`;
  emit({ type: "run", run_id: runId, t: clock, clock: clockLabel(clock, m.period_offsets), trigger, items: fresh.map((o) => o.id) });

  let seq = 0;
  const log = (step: string, name: string, input: unknown, output: unknown, ms = 0) => {
    ch.insert({
      table: "agent_steps", format: "JSONEachRow",
      values: [{ run_id: runId, session_id: opts.sessionId, match_id: opts.matchId, t: clock, seq: seq++, step, name,
        input: JSON.stringify(input ?? null), output: JSON.stringify(output ?? null), duration_ms: Math.round(ms) }],
    }).catch(() => {});
  };
  log("brief", "user", null, brief);

  const tools = toolDefinitions(ctx);
  const messages: BetaMessageParam[] = [{ role: "user", content: brief }];
  const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, tool_calls: 0, turns: 0 };
  let finalText = "";
  let stopReason = "unknown";

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    usage.turns = turn;
    emit({ type: "turn", n: turn });
    const t0 = Date.now();
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      tools,
      messages,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: EFFORT },
      cache_control: { type: "ephemeral" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    for await (const ev of stream) {
      if (ev.type === "content_block_delta") {
        if (ev.delta.type === "thinking_delta") emit({ type: "thinking", text: ev.delta.thinking });
        else if (ev.delta.type === "text_delta") emit({ type: "text", text: ev.delta.text });
      }
    }
    const msg = await stream.finalMessage();
    usage.input_tokens += msg.usage.input_tokens;
    usage.output_tokens += msg.usage.output_tokens;
    usage.cache_read_tokens += msg.usage.cache_read_input_tokens ?? 0;
    stopReason = msg.stop_reason ?? "unknown";
    log("model", MODEL, { turn }, msg.content, Date.now() - t0);

    if (msg.stop_reason === "refusal") {
      emit({ type: "error", message: "The model declined this request." });
      break;
    }
    const toolUses = msg.content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    if (!toolUses.length) {
      finalText = text;
      break;
    }
    if (msg.stop_reason === "max_tokens") {
      emit({ type: "error", message: "Model output hit max_tokens mid tool call; stopping." });
      break;
    }
    messages.push({ role: "assistant", content: msg.content });
    const results: BetaToolResultBlockParam[] = await Promise.all(
      toolUses.map(async (tu) => {
        usage.tool_calls++;
        emit({ type: "tool_call", id: tu.id, name: tu.name, input: tu.input });
        const t1 = Date.now();
        const r = await runTool(ctx, tu.name, tu.input);
        const ms = Date.now() - t1;
        emit({ type: "tool_result", id: tu.id, name: tu.name, result_id: r.resultId, is_error: r.isError, content: r.content, ms });
        log("tool", tu.name, tu.input, r.content, ms);
        return { type: "tool_result" as const, tool_use_id: tu.id, content: JSON.stringify(r.content), is_error: r.isError };
      }),
    );
    messages.push({ role: "user", content: results });
  }

  const ms = Date.now() - started;
  ch.insert({
    table: "agent_runs", format: "JSONEachRow",
    values: [{ run_id: runId, session_id: opts.sessionId, match_id: opts.matchId, t: clock, trigger, model: MODEL, stop_reason: stopReason,
      input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cache_read_tokens: usage.cache_read_tokens,
      tool_calls: usage.tool_calls, duration_ms: ms, final_text: finalText }],
  }).catch(() => {});
  const audit = auditNumbers(ctx, finalText);
  log("audit", "briefing_numbers", null, audit);
  emit({ type: "done", run_id: runId, stop_reason: stopReason, usage, final_text: finalText, ms, audit });
}

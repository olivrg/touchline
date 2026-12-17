import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessageParam, BetaToolResultBlockParam, BetaToolUseBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { getActiveTraceId, propagateAttributes, startActiveObservation, startObservation } from "@langfuse/tracing";
import { ch, investigationScope } from "./clickhouse";
import { flushTelemetry, telemetry, traceUrl } from "./telemetry";
import { detect, playerNames, type Observation } from "./detect";
import { readLedger, type LedgerEntry, type LedgerVersion } from "./ledger";
import { clockLabel, getMatch } from "./match";
import { METRIC_DEFINITIONS } from "./metrics";
import { auditNumbers, runTool, toolDefinitions, type Reassessment, type ToolContext } from "./tools";

export const MODEL = process.env.TOUCHLINE_MODEL ?? "claude-opus-5-5";
const EFFORT = (process.env.TOUCHLINE_EFFORT ?? "medium") as "low" | "medium" | "high";
const MAX_TURNS = 14;

const client = new Anthropic();

const SYSTEM = `You are Touchline, an autonomous tactical analyst: football's tactical VAR. You follow a match through deterministic data tools and keep a decision ledger for the coaching staff of both teams. Every conclusion must be traceable to tool results the staff can inspect.

Each investigation:
1. Orient. Read the brief. Call match_context when shape, personnel or the bench matters.
2. Investigate. Choose your own tools. For any shift worth explaining, set out at least two competing explanations and test them: compare_windows to size the change, zone_map to see where it happened, player_involvement and pass_network to see who drove or lost it, list_events and freeze_frame for specifics. Run independent calls in parallel. Aim for 3-8 tool calls; stop once the evidence settles the question or clearly cannot.
3. Record. Write hypotheses and recommendations with record_entry. A recommendation is a concrete intervention (a substitution from the available bench, a role or shape change, a pressing or build-up adjustment) with its trade-offs. Give every entry monitoring_criteria: what later evidence would reinforce or overturn it.
4. Reassess. For every open ledger entry the new evidence bears on, check its monitoring criteria and call reassess_entry to reinforce, revise or withdraw it, or mark it inconclusive when the new evidence is insufficient either way. Withdraw without hesitation when the data has moved against an entry, and say why.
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
  | { type: "done"; run_id: string; stop_reason: string; usage: Usage; final_text: string; ms: number; audit: { checked: number; traced: number; unverified: string[] };
      validation: { checks: number; rejections: number }; reassessments: Reassessment[]; trigger_type: TriggerType;
      quality: Quality; temporal: { bounded: number; unbounded: number; violations: { sql: string; bound: number }[] };
      observability: { langfuse: "exported" | "disabled" | "degraded"; reason?: string; trace_id?: string; trace_url?: string } }
  | { type: "error"; message: string };

export type TriggerType = "autonomous" | "manual" | "reassessment";
export type Quality = Record<"numerical_traceability" | "evidence_reference_validity" | "temporal_integrity" | "validation_rejections" | "tool_success_rate", { value: number | null; detail: string }>;

type Usage = { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; tool_calls: number; tool_errors: number; turns: number; clickhouse_queries: number; clickhouse_ms: number };

function describeItem(o: Observation) {
  if (o.kind === "fact") return `- [${o.id}] ${o.clock} FACT ${o.title}: ${o.detail}`;
  const e = o.evidence!;
  return `- [${o.id}] ${o.clock} OBSERVATION ${o.title} (window ${e.window_label} vs ${e.prev_window_label}; sample ${e.sample.before} → ${e.sample.after} ${e.sample.unit})`;
}

function describeEntry(l: LedgerEntry) {
  const ev = l.payload.evidence.map((e) => `${e.ref}: ${e.claim}`).join(" | ");
  const hist = l.history.map((h) => `${h.status}@${h.clock}`).join(" → ");
  const crit = l.history[0].payload.monitoring_criteria;
  return `- [${l.entry_id}] ${l.kind.toUpperCase()} · ${l.team} · confidence ${l.confidence} · status ${l.status} (${hist})\n  ${l.title}. ${l.statement}\n  Evidence then: ${ev}${crit?.length ? `\n  Monitoring criteria set at ${l.history[0].clock}: ${crit.join(" | ")}` : ""}${l.payload.reason ? `\n  Last reassessment: ${l.payload.reason}` : ""}`;
}

const bound = (v: unknown, n = 3000) => {
  const s = JSON.stringify(v);
  return s.length <= n ? v : { truncated: true, preview: s.slice(0, n) };
};

type RunOpts = { matchId: number; clock: number; sessionId: string; sinceT: number; question?: string; triggerType?: TriggerType; effort?: "low" | "medium" | "high"; budget?: number };

/** One investigation. Langfuse wraps it as an agent trace; if Langfuse is off or down, the run is unaffected. */
export async function runInvestigation(opts: RunOpts, emit: (e: AgentEvent) => void) {
  const tel = telemetry();
  const triggerType: TriggerType = opts.question ? "manual" : opts.triggerType ?? "autonomous";
  const scope = { traced: tel.enabled, queries: [] as { ms: number; rows: number }[], clock: opts.clock, temporal: { bounded: 0, unbounded: 0, violations: [] as { sql: string; bound: number }[] } };
  const result = await investigationScope.run(scope, () =>
    context.with(ROOT_CONTEXT, () =>
      startActiveObservation(
        "touchline.investigation",
        async (root) => {
          const traceId = getActiveTraceId() ?? "";
          return propagateAttributes(
            {
              sessionId: opts.sessionId,
              traceName: `Touchline ${triggerType} investigation`,
              tags: ["touchline", triggerType, `match:${opts.matchId}`],
              metadata: { match_id: String(opts.matchId), replay_t: opts.clock.toFixed(1), trigger_type: triggerType },
            },
            () => investigate({ ...opts, triggerType }, emit, root, tel.enabled && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId) ? traceId : "", scope),
          );
        },
        { asType: "agent" },
      ),
    ),
  );

  // Deterministic evaluation scores. A score is only sent when its evaluation actually ran; otherwise it is reported unavailable.
  const q = result.quality;
  let observability: Extract<AgentEvent, { type: "done" }>["observability"] = { langfuse: "disabled", reason: tel.reason };
  if (tel.enabled && result.traceId) {
    const c = tel.client!;
    const traceId = result.traceId;
    try {
      for (const [name, v] of Object.entries(q)) {
        if (v.value == null) continue;
        c.score.create({ traceId, name, value: v.value, dataType: "NUMERIC", comment: v.detail });
      }
      for (const r of result.reassessments) {
        c.score.create({ traceId, name: "reassessment_verdict", value: r.verdict, dataType: "CATEGORICAL",
          comment: `${r.entry_id} v${r.from_version}→v${r.to_version} at ${r.new_clock}; previous version written at ${r.previous_clock} (trace ${r.previous_trace_id || "n/a"}), original at ${r.original_clock} (trace ${r.original_trace_id || "n/a"}).` });
        for (const earlier of new Set([r.previous_trace_id, r.original_trace_id].filter(Boolean)))
          c.score.create({ traceId: earlier, name: "later_reassessment", value: r.verdict, dataType: "CATEGORICAL",
            comment: `${r.entry_id} was ${r.verdict} at ${r.new_clock} (v${r.to_version}) by trace ${traceId}.` });
      }
    } catch {}
    const flushed = await flushTelemetry();
    observability = flushed.ok
      ? { langfuse: "exported", trace_id: traceId, trace_url: await traceUrl(traceId) }
      : { langfuse: "degraded", reason: flushed.error, trace_id: traceId };
  } else if (tel.enabled) {
    observability = { langfuse: "degraded", reason: "No active trace id" };
  }

  ch.insert({
    table: "agent_runs", format: "JSONEachRow",
    values: [{ run_id: result.runId, session_id: opts.sessionId, match_id: opts.matchId, t: result.clock, trigger: result.trigger, model: MODEL, stop_reason: result.stopReason,
      input_tokens: result.usage.input_tokens, output_tokens: result.usage.output_tokens, cache_read_tokens: result.usage.cache_read_tokens,
      tool_calls: result.usage.tool_calls, duration_ms: result.ms, final_text: result.finalText, trace_id: result.traceId, trigger_type: triggerType,
      langfuse_status: observability.langfuse, validation_rejections: result.validation.rejections, audit_checked: result.audit.checked, audit_traced: result.audit.traced }],
  }).catch(() => {});

  emit({ type: "done", run_id: result.runId, stop_reason: result.stopReason, usage: result.usage, final_text: result.finalText, ms: result.ms,
    audit: result.audit, validation: { checks: result.validation.checks, rejections: result.validation.rejections }, reassessments: result.reassessments,
    trigger_type: triggerType, observability, quality: q, temporal: scope.temporal });
}

async function investigate(
  opts: RunOpts & { triggerType: TriggerType },
  emit: (e: AgentEvent) => void,
  root: { update: (a: Record<string, unknown>) => unknown },
  traceId: string,
  scope: { queries: { ms: number; rows: number }[]; temporal: { bounded: number; unbounded: number; violations: { sql: string; bound: number }[] } },
) {
  const started = Date.now();
  const m = await getMatch(opts.matchId);
  const clock = Math.max(0, Math.min(opts.clock, m.end_t));
  const teams: [string, string] = [m.home_team, m.away_team];

  const retrieval = startObservation("clickhouse.match-context", { input: { match_id: opts.matchId, replay_t: clock, since_t: opts.sinceT } }, { asType: "retriever" });
  const [det, ledger, names] = await Promise.all([
    detect(opts.matchId, clock),
    readLedger(opts.sessionId, opts.matchId, clock),
    playerNames(opts.matchId),
  ]);
  const runId = crypto.randomUUID();
  const fresh = det.observations.filter((o) => o.t > opts.sinceT);
  const goals = Object.fromEntries(teams.map((tm) => [tm, det.observations.filter((o) => o.category === "goal" && o.team === tm).length]));
  const open = ledger.filter((l) => l.status !== "withdrawn");
  retrieval.update({ output: { observations_visible: det.observations.length, new_items: fresh.map((o) => o.id), open_ledger_entries: open.map((l) => `${l.entry_id} v${l.version} ${l.status}`) } }).end();

  const ctx: ToolContext = {
    matchId: opts.matchId, clock, teams, offsets: m.period_offsets, sessionId: opts.sessionId, runId, names,
    observations: new Map(det.observations.map((o) => [o.id, o])),
    ledger, results: new Map(), entryCounter: { n: 0 },
    onLedger: (entry) => emit({ type: "ledger", entry }),
    traceId, validation: { checks: 0, rejections: 0, failures: [] }, reassessments: [],
    evidence: { refs: 0, valid: 0, numbers: 0, numbersTraced: 0 },
    budget: { max: opts.budget ?? 0, used: 0 },
  };

  const half2 = m.period_offsets[1];
  const task =
    opts.question
      ? `The staff ask: "${opts.question}"\nCheck the premise against the data before answering; if the data does not support it, say so plainly. Investigate with the tools, record new hypotheses or recommendations only where the answer produces them, and reassess any open entry the evidence bears on.`
      : opts.triggerType === "reassessment"
        ? `Reassess every open ledger entry against all evidence available now. For each, test it with the tools and call reassess_entry to reinforce, revise or withdraw it. Record a new entry only if the evidence demands one.`
        : `Investigate the new items. Decide which matter tactically, test competing explanations with the tools, record hypotheses and, where warranted, a recommendation for either team. Reassess every open entry the new evidence bears on. If nothing material has changed, say so and record nothing.`;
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
    task,
    ...(opts.budget ? [``, `Budget: at most ${opts.budget} analytical tool calls this investigation; plan them and run independent calls in parallel.`] : []),
  ].join("\n");

  const trigger = opts.question ? `question: ${opts.question}` : `${opts.triggerType}: ${fresh.length} new items`;
  root.update({
    input: { trigger_type: opts.triggerType, question: opts.question, replay_clock: clockLabel(clock, m.period_offsets), replay_t: clock, since_t: opts.sinceT, new_items: fresh.map((o) => o.id) },
    metadata: { run_id: runId, match_id: opts.matchId, session_id: opts.sessionId, open_ledger_entries: open.map((l) => l.entry_id), model: MODEL, effort: opts.effort ?? EFFORT },
  });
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
  const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, tool_calls: 0, tool_errors: 0, turns: 0, clickhouse_queries: 0, clickhouse_ms: 0 };
  let finalText = "";
  let stopReason = "unknown";
  let lastToolSummary: unknown = null;

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    usage.turns = turn;
    emit({ type: "turn", n: turn });
    const t0 = Date.now();
    const gen = startObservation(`anthropic.messages turn ${turn}`, {
      model: MODEL,
      input: turn === 1 ? { system: "Touchline system prompt (static)", brief } : { tool_results: lastToolSummary },
      modelParameters: { max_tokens: 16000, effort: opts.effort ?? EFFORT, thinking: "adaptive (summarized display)", fallbacks: "default" },
    }, { asType: "generation" });
    let msg;
    try {
      const stream = client.beta.messages.stream({
        model: MODEL,
        max_tokens: 16000,
        system: SYSTEM,
        tools,
        messages,
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: opts.effort ?? EFFORT },
        cache_control: { type: "ephemeral" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
      let first = true;
      for await (const ev of stream) {
        if (ev.type === "content_block_delta") {
          if (first) { gen.update({ completionStartTime: new Date() }); first = false; }
          if (ev.delta.type === "thinking_delta") emit({ type: "thinking", text: ev.delta.thinking });
          else if (ev.delta.type === "text_delta") emit({ type: "text", text: ev.delta.text });
        }
      }
      msg = await stream.finalMessage();
    } catch (err) {
      gen.update({ level: "ERROR", statusMessage: err instanceof Error ? err.message : String(err) }).end();
      throw err;
    }
    const cacheRead = msg.usage.cache_read_input_tokens ?? 0;
    const cacheWrite = msg.usage.cache_creation_input_tokens ?? 0;
    usage.input_tokens += msg.usage.input_tokens;
    usage.output_tokens += msg.usage.output_tokens;
    usage.cache_read_tokens += cacheRead;
    usage.cache_write_tokens += cacheWrite;
    stopReason = msg.stop_reason ?? "unknown";
    const toolUses = msg.content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const thinkingSummary = msg.content.flatMap((b) => (b.type === "thinking" ? [b.thinking] : [])).join("\n");
    gen.update({
      output: { stop_reason: msg.stop_reason, text: text || undefined, tool_calls: toolUses.map((t) => ({ name: t.name, input: t.input })), thinking_summary: thinkingSummary || undefined },
      usageDetails: { input: msg.usage.input_tokens, output: msg.usage.output_tokens, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite },
      metadata: { served_model: msg.model, duration_ms: Date.now() - t0 },
      ...(msg.stop_reason === "refusal" || msg.stop_reason === "max_tokens" ? { level: "WARNING" as const, statusMessage: `stop_reason ${msg.stop_reason}` } : {}),
    }).end();
    log("model", MODEL, { turn }, msg.content, Date.now() - t0);

    if (msg.stop_reason === "refusal") {
      emit({ type: "error", message: "The model declined this request." });
      break;
    }
    if (!toolUses.length) {
      finalText = text;
      break;
    }
    if (msg.stop_reason === "max_tokens") {
      emit({ type: "error", message: "Model output hit max_tokens mid tool call; stopping." });
      break;
    }
    messages.push({ role: "assistant", content: msg.content });
    const summaries: unknown[] = [];
    const results: BetaToolResultBlockParam[] = await Promise.all(
      toolUses.map((tu) =>
        startActiveObservation(`tool.${tu.name}`, async (obs) => {
          usage.tool_calls++;
          emit({ type: "tool_call", id: tu.id, name: tu.name, input: tu.input });
          obs.update({ input: tu.input });
          const t1 = Date.now();
          let r: Awaited<ReturnType<typeof runTool>>;
          try {
            r = await runTool(ctx, tu.name, tu.input);
          } catch (err) {
            r = { isError: true, content: { error: `Tool failed: ${err instanceof Error ? err.message : String(err)}` } };
          }
          const ms = Date.now() - t1;
          if (r.isError) usage.tool_errors++;
          obs.update({
            output: bound(r.content),
            metadata: { result_id: r.resultId, duration_ms: ms, is_error: r.isError },
            ...(r.isError ? { level: "WARNING" as const, statusMessage: String((r.content as { error?: string }).error ?? "tool error") } : {}),
          });
          emit({ type: "tool_result", id: tu.id, name: tu.name, result_id: r.resultId, is_error: r.isError, content: r.content, ms });
          log("tool", tu.name, tu.input, r.content, ms);
          summaries.push({ tool: tu.name, result_id: r.resultId, is_error: r.isError, preview: bound(r.content, 400) });
          return { type: "tool_result" as const, tool_use_id: tu.id, content: JSON.stringify(r.content), is_error: r.isError };
        }, { asType: "tool" }),
      ),
    );
    lastToolSummary = summaries;
    messages.push({ role: "user", content: results });
  }

  const audit = auditNumbers(ctx, finalText);
  startObservation("briefing", {
    input: { audit_scope: "all tool results and observations visible in this run" },
    output: { briefing: finalText, numeric_audit: audit },
    level: audit.unverified.length ? "WARNING" : "DEFAULT",
    statusMessage: audit.unverified.length ? `Unverified numbers: ${audit.unverified.join(", ")}` : `${audit.traced}/${audit.checked} numbers traced`,
    metadata: { note: "Limited numerical evidence check, not factual validation." },
  }, { asType: "span" }).end();
  log("audit", "briefing_numbers", null, audit);

  usage.clickhouse_queries = scope.queries.length;
  usage.clickhouse_ms = scope.queries.reduce((a, q) => a + q.ms, 0);
  const ms = Date.now() - started;
  const ledgerChanges = [...ctx.results.keys()].filter((k) => k.startsWith("entry:")).map((k) => k.slice(6));
  root.update({
    output: { status: stopReason === "end_turn" ? "completed" : stopReason, briefing: finalText, new_entries: ledgerChanges, reassessments: ctx.reassessments, numeric_audit: audit,
      evidence_guard: { checks: ctx.validation.checks, rejections: ctx.validation.rejections, failures: ctx.validation.failures } },
    metadata: { duration_ms: ms, turns: usage.turns, tool_calls: usage.tool_calls, tool_errors: usage.tool_errors, clickhouse_queries: usage.clickhouse_queries, clickhouse_ms: usage.clickhouse_ms,
      reassessed_entries: ctx.reassessments.map((r) => r.entry_id), preceding_runs: [...new Set(ctx.reassessments.map((r) => r.previous_run_id))],
      preceding_traces: [...new Set(ctx.reassessments.map((r) => r.previous_trace_id).filter(Boolean))] },
    ...(stopReason !== "end_turn" ? { level: "WARNING" as const, statusMessage: `stop_reason ${stopReason}` } : {}),
  });
  const nChecked = ctx.evidence.numbers + audit.checked;
  const nTraced = ctx.evidence.numbersTraced + audit.traced;
  const tv = scope.temporal;
  const quality: Quality = {
    numerical_traceability: nChecked
      ? { value: nTraced / nChecked, detail: `${nTraced}/${nChecked} numbers in attempted ledger writes and the briefing appear in a cited ClickHouse result or observation. Limited numerical check, not factual validation.` }
      : { value: null, detail: "Unavailable: no auditable numbers in this run." },
    evidence_reference_validity: ctx.evidence.refs
      ? { value: ctx.evidence.valid / ctx.evidence.refs, detail: `${ctx.evidence.valid}/${ctx.evidence.refs} evidence references in ledger writes resolved to a result or observation available in this run.` }
      : { value: null, detail: "Unavailable: no ledger writes cited evidence in this run." },
    temporal_integrity: tv.bounded
      ? { value: tv.violations.length ? 0 : 1, detail: `${tv.bounded} time-bounded ClickHouse queries checked at runtime; ${tv.violations.length} had an upper bound after the replay clock (t=${clock.toFixed(1)}). ${tv.unbounded} queries had no time parameter (squad and match metadata, or freeze-frame rows of an event already checked to be before the clock).` }
      : { value: null, detail: "Unavailable: no time-bounded queries ran." },
    validation_rejections: { value: ctx.validation.rejections, detail: `${ctx.validation.rejections} of ${ctx.validation.checks} ledger writes rejected by the numerical evidence guard.` },
    tool_success_rate: usage.tool_calls
      ? { value: (usage.tool_calls - usage.tool_errors) / usage.tool_calls, detail: `${usage.tool_calls - usage.tool_errors}/${usage.tool_calls} tool calls succeeded.` }
      : { value: null, detail: "Unavailable: no tool calls." },
  };
  root.update({ metadata: { quality } });
  return { runId, traceId, clock, trigger, stopReason, usage, finalText, ms, audit, validation: ctx.validation, reassessments: ctx.reassessments, quality };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
import "server-only";
import { z } from "zod";
import type { BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { startObservation } from "@langfuse/tracing";
import { query } from "./clickhouse";
import { windowMetrics } from "./metrics";
import { clockLabel } from "./match";
import type { Observation } from "./detect";
import { writeLedger, type LedgerEntry, type LedgerPayload, type LedgerVersion } from "./ledger";

/**
 * Agent tools. The model never chooses the clock: every query is bounded by ctx.clock here, in code.
 * Every successful analytical result gets a result_id (R1, R2, ...) that ledger entries must cite.
 */

export type ToolContext = {
  matchId: number;
  clock: number;
  teams: [string, string];
  offsets: number[];
  sessionId: string;
  runId: string;
  names: Map<string, string>;
  observations: Map<string, Observation>;
  ledger: LedgerEntry[];
  results: Map<string, { tool: string; result: unknown }>;
  onLedger: (entry: LedgerVersion) => void;
  entryCounter: { n: number };
  traceId: string;
  validation: { checks: number; rejections: number; failures: { tool: string; reason: string }[] };
  reassessments: Reassessment[];
  evidence: { refs: number; valid: number; numbers: number; numbersTraced: number };
  budget: { max: number; used: number };
};

export type Reassessment = {
  entry_id: string; verdict: string; from_version: number; to_version: number;
  original_run_id: string; original_trace_id: string; original_clock: string; original_t: number;
  previous_run_id: string; previous_trace_id: string; previous_clock: string; previous_t: number;
  new_clock: string; new_t: number;
};

const NOTE = "Limited numerical evidence check: each number must appear in a cited tool result. It does not verify that the claim is correct.";

/** Evidence guard with a Langfuse guardrail observation. Throws ToolError on rejection. */
function guard(ctx: ToolContext, tool: string, refs: string[], texts: string[]) {
  ctx.validation.checks++;
  let reason: string | undefined;
  let bad: string[] = [];
  const unknown = refs.filter((r) => !ctx.results.has(r) && !ctx.observations.has(r));
  ctx.evidence.refs += refs.length;
  ctx.evidence.valid += refs.length - unknown.length;
  const counted = countNumbers(texts);
  if (unknown.length) reason = `Unknown evidence refs: ${unknown.join(", ")}. Cite result_ids from this investigation (R1, R2, ...) or observation ids given in the brief.`;
  else {
    bad = unverified(texts, refs, ctx);
    ctx.evidence.numbers += counted;
    ctx.evidence.numbersTraced += counted - texts.reduce((a, tx) => a + [...tx.matchAll(/\d+(?:\.\d+)?/g)].filter((m) => bad.includes(m[0])).length, 0);
    if (bad.length) reason = `These numbers do not appear in any cited result: ${bad.join(", ")}. Cite the result that contains them, or remove them. Do not compute new numbers yourself.`;
  }
  startObservation("evidence-number-guard", {
    input: { tool, cited_refs: refs },
    output: { passed: !reason, unknown_refs: unknown, unverified_numbers: bad },
    level: reason ? "WARNING" : "DEFAULT",
    statusMessage: reason ? `Rejected: ${reason}` : "Passed",
    metadata: { note: NOTE },
  }, { asType: "guardrail" }).end();
  if (reason) {
    ctx.validation.rejections++;
    ctx.validation.failures.push({ tool, reason });
    throw new ToolError(reason);
  }
}

/** Bounded excerpt of the data behind an evidence ref, so evaluators see the evidence, not just the claim. */
export function evidenceExcerpt(ctx: ToolContext, ref: string, n = 1500) {
  const r = ctx.results.get(ref);
  const o = ctx.observations.get(ref);
  const data = r ? { source: `ClickHouse result from ${r.tool}`, result: r.result } : o ? { source: "Touchline data feed (deterministic)", observation: o } : { source: "unresolved reference" };
  const json = JSON.stringify(data);
  return json.length <= n ? data : { source: data.source, excerpt: json.slice(0, n) + "…" };
}

function ledgerSpan(ctx: ToolContext, v: Omit<LedgerVersion, "created_at">, extra: Record<string, unknown> = {}) {
  startObservation("ledger.write", {
    input: {
      replay_clock: v.clock,
      cited_evidence: v.payload.evidence.map((e) => ({ ref: e.ref, claim: e.claim, data: evidenceExcerpt(ctx, e.ref) })),
      tested_alternatives: v.payload.alternatives,
    },
    output: { entry_id: v.entry_id, version: v.version, kind: v.kind, status: v.status, team: v.team, title: v.title, statement: v.statement,
      confidence: v.confidence, trade_offs: v.payload.trade_offs, monitoring_criteria: v.payload.monitoring_criteria, reason: v.payload.reason },
    metadata: { clock: v.clock, t: v.t, run_id: v.run_id, stored: "clickhouse touchline.ledger (append-only)", ...extra },
  }, { asType: "span" }).end();
}

export class ToolError extends Error {}

const TOUCH_TYPES = ["Pass", "Carry", "Ball Receipt*", "Dribble", "Shot", "Miscontrol", "Dispossessed"];
const DEF_TYPES = ["Pressure", "Duel", "Interception", "Ball Recovery", "Block", "Clearance", "Foul Committed"];

const Window = z.object({
  from_t: z.number().describe("Window start, seconds of play (exclusive)."),
  to_t: z.number().describe("Window end, seconds of play (inclusive). Clamped to the current clock."),
});

function clampWindow(ctx: ToolContext, w: z.infer<typeof Window>) {
  const from = Math.max(-1, w.from_t);
  const to = Math.min(w.to_t, ctx.clock);
  if (to <= from) throw new ToolError(`Empty window after clamping to the current clock (t=${ctx.clock.toFixed(0)}). Future data is not available.`);
  return {
    from, to,
    label: `${clockLabel(Math.max(0, from), ctx.offsets)}–${clockLabel(to, ctx.offsets)}`,
    clamped: w.to_t > ctx.clock,
  };
}

const team = (ctx: ToolContext) =>
  z.string().refine((s) => ctx.teams.includes(s), { message: `team must be one of: ${ctx.teams.join(", ")}` });
const nick = (ctx: ToolContext, n: string) => ctx.names.get(n) ?? n;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

const SHARE_METRICS = new Set(["possession_share", "field_tilt", "pass_completion"]);

// ---------- analytical tools ----------

async function matchContext(ctx: ToolContext) {
  const shapes = await query<{ team: string; type: string; t: number; raw: string }>(
    `SELECT team, type, t, raw FROM events WHERE match_id = {m:UInt32} AND t <= {c:Float64} AND type IN ('Starting XI','Tactical Shift') ORDER BY t, idx`,
    { m: ctx.matchId, c: ctx.clock },
  );
  const changes = await query<{ team: string; t: number; type: string; player: string; sub_replacement: string; position: string; card: string }>(
    `SELECT team, t, type, player, sub_replacement, position, card FROM events
     WHERE match_id = {m:UInt32} AND t <= {c:Float64} AND (type = 'Substitution' OR card != '') ORDER BY t, idx`,
    { m: ctx.matchId, c: ctx.clock },
  );
  const goals = await query<{ team: string; n: number }>(
    `SELECT team, count() AS n FROM events WHERE match_id = {m:UInt32} AND t <= {c:Float64}
     AND ((type = 'Shot' AND outcome = 'Goal') OR type = 'Own Goal For') GROUP BY team`,
    { m: ctx.matchId, c: ctx.clock },
  );
  const squad = await query<{ team: string; player_name: string; jersey: number }>(
    `SELECT team, player_name, jersey FROM lineups FINAL WHERE match_id = {m:UInt32}`,
    { m: ctx.matchId },
  );
  const out: Record<string, any> = {};
  for (const tm of ctx.teams) {
    const latest = shapes.filter((s) => s.team === tm).at(-1);
    const tactics = latest ? JSON.parse(latest.raw).tactics : { formation: null, lineup: [] };
    const xi = new Map<string, string>(tactics.lineup.map((p: any) => [p.player.name, p.position.name]));
    const subbedOff: string[] = [];
    const used: string[] = [];
    for (const c of changes.filter((c) => c.team === tm && c.type === "Substitution")) {
      subbedOff.push(c.player);
      used.push(c.sub_replacement);
      if (latest && c.t > latest.t && xi.has(c.player)) {
        const pos = xi.get(c.player)!;
        xi.delete(c.player);
        xi.set(c.sub_replacement, pos);
      }
    }
    const cards = changes.filter((c) => c.team === tm && c.card).map((c) => ({ player: nick(ctx, c.player), card: c.card, clock: clockLabel(Number(c.t), ctx.offsets) }));
    for (const c of cards) if (c.card === "Red Card" || c.card === "Second Yellow") for (const [p] of xi) if (nick(ctx, p) === c.player) xi.delete(p);
    out[tm] = {
      goals: Number(goals.find((g) => g.team === tm)?.n ?? 0),
      formation: tactics.formation ? String(tactics.formation).split("").join("-") : null,
      on_pitch: [...xi.entries()].map(([p, pos]) => ({ player: nick(ctx, p), position: pos })),
      substitutions_used: used.length,
      subbed_off: subbedOff.map((p) => nick(ctx, p)),
      bench_available: squad
        .filter((s) => s.team === tm && !xi.has(s.player_name) && !subbedOff.includes(s.player_name))
        .map((s) => ({ player: nick(ctx, s.player_name), jersey: s.jersey })),
      cards,
    };
  }
  return { clock: clockLabel(ctx.clock, ctx.offsets), t: r3(ctx.clock), teams: out };
}

async function compareWindows(ctx: ToolContext, input: { window_a: z.infer<typeof Window>; window_b: z.infer<typeof Window> }) {
  const a = clampWindow(ctx, input.window_a);
  const b = clampWindow(ctx, input.window_b);
  const [ma, mb] = await Promise.all([
    windowMetrics(ctx.matchId, ctx.clock, ctx.teams, a.from, a.to),
    windowMetrics(ctx.matchId, ctx.clock, ctx.teams, b.from, b.to),
  ]);
  const change: Record<string, Record<string, number | null>> = {};
  for (const tm of ctx.teams) {
    change[tm] = {};
    for (const [k, vb] of Object.entries(mb.teams[tm])) {
      const va = (ma.teams[tm] as any)[k];
      const d = vb == null || va == null ? null : r3((vb as number) - va);
      change[tm][k] = d;
      if (SHARE_METRICS.has(k) && d != null) change[tm][`${k}_pp`] = Math.round(d * 1000) / 10;
    }
  }
  return {
    window_a: { label: a.label, from_t: a.from, to_t: a.to, teams: ma.teams },
    window_b: { label: b.label, from_t: b.from, to_t: b.to, teams: mb.teams, clamped_to_clock: b.clamped },
    change_b_minus_a: change,
  };
}

const ACTIONS = {
  touches: `type IN ('${TOUCH_TYPES.join("','")}')`,
  passes_received: `type = 'Ball Receipt*' AND outcome = 'Complete'`,
  pressures: `type = 'Pressure'`,
  defensive_actions: `type IN ('${DEF_TYPES.join("','")}')`,
  shots: `type = 'Shot'`,
  progressive_actions: `(type = 'Pass' AND outcome = 'Complete' OR type = 'Carry') AND end_x - x >= 10 AND end_x >= 60`,
  ball_losses: `type IN ('Dispossessed','Miscontrol') OR (type = 'Pass' AND outcome != 'Complete')`,
} as const;

const COLS = ["own box zone (0-20)", "defensive third (20-40)", "own half middle (40-60)", "opp half middle (60-80)", "attacking third (80-100)", "opp box zone (100-120)"];
const LANES = ["left", "centre", "right"];

async function zoneMap(ctx: ToolContext, input: { team: string; action: keyof typeof ACTIONS } & z.infer<typeof Window>) {
  const w = clampWindow(ctx, input);
  const rows = await query<{ col: number; lane: number; n: number }>(
    `SELECT least(intDiv(toUInt32(greatest(x, 0)), 20), 5) AS col, multiIf(y < 80/3, 0, y < 160/3, 1, 2) AS lane, count() AS n
     FROM events
     WHERE match_id = {m:UInt32} AND t > {from:Float64} AND t <= {to:Float64} AND team = {team:String} AND x IS NOT NULL
       AND (${ACTIONS[input.action]})
     GROUP BY col, lane`,
    { m: ctx.matchId, from: w.from, to: w.to, team: input.team },
  );
  const grid = LANES.map(() => COLS.map(() => 0));
  let total = 0;
  for (const r of rows) { grid[Number(r.lane)][Number(r.col)] = Number(r.n); total += Number(r.n); }
  const byCol = COLS.map((c, i) => ({ zone: c, count: grid.reduce((a, l) => a + l[i], 0) }));
  const byLane = LANES.map((l, i) => ({ lane: l, count: grid[i].reduce((a, b) => a + b, 0) }));
  return {
    team: input.team, action: input.action, window: w.label, from_t: w.from, to_t: w.to, total,
    orientation: "x from the team's own goal (0) to the opponent's goal (120); lanes from the team's attacking perspective",
    by_length: byCol.map((c) => ({ ...c, share: total ? r3(c.count / total) : 0 })),
    by_lane: byLane.map((l) => ({ ...l, share: total ? r3(l.count / total) : 0 })),
    grid_lane_by_col: grid,
  };
}

async function playerInvolvement(ctx: ToolContext, input: { team: string } & z.infer<typeof Window>) {
  const w = clampWindow(ctx, input);
  const rows = await query<any>(
    `SELECT player, argMax(position, t) AS position,
        countIf(${ACTIONS.touches}) AS touches,
        countIf(type = 'Pass') AS passes,
        countIf(type = 'Pass' AND outcome = 'Complete') AS passes_completed,
        countIf(${ACTIONS.progressive_actions}) AS progressive_actions,
        countIf(type = 'Ball Receipt*' AND outcome = 'Complete' AND x >= 80) AS final_third_receptions,
        countIf(type = 'Pressure') AS pressures,
        countIf(${ACTIONS.defensive_actions}) AS defensive_actions,
        countIf(${ACTIONS.ball_losses}) AS ball_losses,
        countIf(type = 'Shot') AS shots,
        round(sumIf(ifNull(shot_xg, 0), type = 'Shot'), 3) AS xg,
        round(avgIf(x, x IS NOT NULL AND (${ACTIONS.touches})), 1) AS avg_x,
        round(avgIf(y, y IS NOT NULL AND (${ACTIONS.touches})), 1) AS avg_y
     FROM events
     WHERE match_id = {m:UInt32} AND t > {from:Float64} AND t <= {to:Float64} AND team = {team:String} AND player != ''
     GROUP BY player ORDER BY touches DESC LIMIT 16`,
    { m: ctx.matchId, from: w.from, to: w.to, team: input.team },
  );
  return {
    team: input.team, window: w.label, from_t: w.from, to_t: w.to,
    players: rows.map((r) => ({
      ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === "player" || k === "position" ? v : Number(v)])),
      player: nick(ctx, r.player),
    })),
  };
}

const GROUP_SQL = `multiIf(position = 'Goalkeeper', 'GK', position LIKE '%Back%', 'DEF', position LIKE '%Midfield%', 'MID', 'ATT')`;

async function passNetwork(ctx: ToolContext, input: { team: string; min_passes?: number } & z.infer<typeof Window>) {
  const w = clampWindow(ctx, input);
  const p = { m: ctx.matchId, from: w.from, to: w.to, team: input.team, min: input.min_passes ?? 2 };
  const [edges, nodes, groups] = await Promise.all([
    query<{ passer: string; recipient: string; n: number }>(
      `SELECT player AS passer, pass_recipient AS recipient, count() AS n FROM events
       WHERE match_id = {m:UInt32} AND t > {from:Float64} AND t <= {to:Float64} AND team = {team:String}
         AND type = 'Pass' AND outcome = 'Complete' AND pass_recipient != ''
       GROUP BY passer, recipient HAVING n >= {min:UInt32} ORDER BY n DESC LIMIT 25`, p),
    query<{ player: string; ax: number; ay: number; n: number }>(
      `SELECT player, round(avg(x), 1) AS ax, round(avg(y), 1) AS ay, count() AS n FROM events
       WHERE match_id = {m:UInt32} AND t > {from:Float64} AND t <= {to:Float64} AND team = {team:String}
         AND type IN ('Pass', 'Ball Receipt*', 'Carry') AND x IS NOT NULL AND player != ''
       GROUP BY player ORDER BY n DESC LIMIT 14`, p),
    query<{ grp: string; passes: number; completed: number; received: number }>(
      `SELECT ${GROUP_SQL} AS grp, countIf(type = 'Pass') AS passes, countIf(type = 'Pass' AND outcome = 'Complete') AS completed,
              countIf(type = 'Ball Receipt*' AND outcome = 'Complete') AS received
       FROM events WHERE match_id = {m:UInt32} AND t > {from:Float64} AND t <= {to:Float64} AND team = {team:String} AND position != ''
       GROUP BY grp ORDER BY grp`, p),
  ]);
  return {
    team: input.team, window: w.label, from_t: w.from, to_t: w.to,
    edges: edges.map((e) => ({ passer: nick(ctx, e.passer), recipient: nick(ctx, e.recipient), completed_passes: Number(e.n) })),
    nodes: nodes.map((n) => ({ player: nick(ctx, n.player), avg_x: Number(n.ax), avg_y: Number(n.ay), involvements: Number(n.n) })),
    by_position_group: groups.map((g) => ({ group: g.grp, passes: Number(g.passes), completed: Number(g.completed), received: Number(g.received) })),
  };
}

async function listEvents(ctx: ToolContext, input: { team?: string; types?: string[]; limit?: number } & z.infer<typeof Window>) {
  const w = clampWindow(ctx, input);
  const rows = await query<any>(
    `SELECT event_id, t, type, sub_type, outcome, team, player, pass_recipient, x, y, end_x, end_y, shot_xg, under_pressure, play_pattern, has_360
     FROM events
     WHERE match_id = {m:UInt32} AND t > {from:Float64} AND t <= {to:Float64} AND type != 'Ball Receipt*'
       ${input.team ? "AND team = {team:String}" : ""} ${input.types?.length ? "AND type IN {types:Array(String)}" : ""}
     ORDER BY t, idx LIMIT {limit:UInt32}`,
    { m: ctx.matchId, from: w.from, to: w.to, team: input.team ?? "", types: input.types ?? [], limit: Math.min(input.limit ?? 30, 40) },
  );
  return {
    window: w.label, from_t: w.from, to_t: w.to, count: rows.length,
    events: rows.map((e) => ({
      event_id: e.event_id, clock: clockLabel(Number(e.t), ctx.offsets), type: e.type, sub_type: e.sub_type || undefined,
      outcome: e.outcome || undefined, team: e.team, player: nick(ctx, e.player) || undefined,
      recipient: e.pass_recipient ? nick(ctx, e.pass_recipient) : undefined,
      x: e.x, y: e.y, end_x: e.end_x ?? undefined, end_y: e.end_y ?? undefined,
      xg: e.shot_xg ?? undefined, under_pressure: e.under_pressure ? true : undefined,
      play_pattern: e.play_pattern, has_freeze_frame: e.has_360 ? true : undefined,
    })),
  };
}

async function freezeFrame(ctx: ToolContext, input: { event_id: string }) {
  const [ev] = await query<any>(
    `SELECT event_id, t, type, team, player, x, y, outcome FROM events WHERE match_id = {m:UInt32} AND event_id = {e:String} AND t <= {c:Float64}`,
    { m: ctx.matchId, e: input.event_id, c: ctx.clock },
  );
  if (!ev) throw new ToolError("Unknown event_id, or the event is after the current clock.");
  const players = await query<{ teammate: number; actor: number; keeper: number; x: number; y: number }>(
    `SELECT teammate, actor, keeper, x, y FROM freeze_frames WHERE match_id = {m:UInt32} AND event_id = {e:String}`,
    { m: ctx.matchId, e: input.event_id },
  );
  if (!players.length) throw new ToolError("No freeze frame recorded for this event.");
  const opp = players.filter((p) => !p.teammate);
  const mates = players.filter((p) => p.teammate);
  const deepestOutfieldOpp = opp.filter((p) => !p.keeper).reduce((m, p) => Math.max(m, Number(p.x)), 0);
  return {
    event: { event_id: ev.event_id, clock: clockLabel(Number(ev.t), ctx.offsets), type: ev.type, team: ev.team, player: nick(ctx, ev.player), x: ev.x, y: ev.y, outcome: ev.outcome || undefined },
    orientation: "acting team attacks towards x = 120",
    visible_teammates: mates.length,
    visible_opponents: opp.length,
    opponents_goal_side_of_ball: opp.filter((p) => Number(p.x) > Number(ev.x)).length,
    deepest_visible_outfield_opponent_x: r3(deepestOutfieldOpp),
    players: players.map((p) => ({ team: p.teammate ? ev.team : "opponent", actor: !!p.actor, keeper: !!p.keeper, x: r3(Number(p.x)), y: r3(Number(p.y)) })),
  };
}

// ---------- number verification ----------

function collectNumbers(v: unknown, out: number[]) {
  if (typeof v === "number" && Number.isFinite(v)) out.push(v, Math.abs(v), ...(Math.abs(v) <= 1 ? [Math.abs(v) * 100] : []));
  else if (typeof v === "string") for (const m of v.matchAll(/\d+(?:\.\d+)?/g)) out.push(Number(m[0]));
  else if (Array.isArray(v)) v.forEach((x) => collectNumbers(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectNumbers(x, out));
  return out;
}

function numberMatches(text: string, allowed: number[]) {
  const n = Number(text);
  const d = text.includes(".") ? text.split(".")[1].length : 0;
  const unit = 10 ** -d;
  return allowed.some((v) => Math.abs(n - v) <= unit / 2 + 1e-9 || Math.abs(n - Math.trunc(v / unit) * unit) < 1e-9);
}

function countNumbers(texts: string[]) {
  let n = 0;
  for (const text of texts)
    for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) {
      const after = text[m.index! + m[0].length] ?? "";
      if (after === "'" || after === "’") continue;
      if (!m[0].includes(".") && Number(m[0]) <= 12) continue;
      n++;
    }
  return n;
}

/** Numbers in `texts` that appear in none of the cited sources. Small counts (<= 12) and minute marks (70') are exempt. */
function unverified(texts: string[], refs: string[], ctx: ToolContext) {
  const allowed: number[] = [];
  for (const ref of refs) {
    const r = ctx.results.get(ref);
    if (r) collectNumbers(r.result, allowed);
    const o = ctx.observations.get(ref);
    if (o) collectNumbers(o, allowed);
  }
  const bad: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) {
      const after = text[m.index! + m[0].length] ?? "";
      if (after === "'" || after === "’") continue;
      if (!m[0].includes(".") && Number(m[0]) <= 12) continue;
      if (!numberMatches(m[0], allowed)) bad.push(m[0]);
    }
  }
  return [...new Set(bad)];
}


// ---------- ledger tools ----------

const EvidenceRef = z.object({
  ref: z.string().describe("A result_id from this investigation (e.g. R3) or an observation id from the brief."),
  claim: z.string().describe("What that result shows. Any number here must appear in the cited result."),
});

const RecordEntry = z.object({
  kind: z.enum(["hypothesis", "recommendation"]),
  team: z.string().describe("Team the entry is about."),
  title: z.string().max(110).describe("One line, plain English."),
  statement: z.string().describe("The hypothesis or recommendation in 1-3 sentences. Hypotheses must not claim causation the evidence cannot show."),
  confidence: z.enum(["low", "medium", "high"]),
  evidence: z.array(EvidenceRef).min(1),
  alternatives: z.array(z.object({
    hypothesis: z.string(),
    status: z.enum(["rejected", "unresolved"]),
    reason: z.string(),
    ref: z.string().optional(),
  })).optional().describe("Required for hypotheses: competing explanations you tested and what the data said."),
  trade_offs: z.array(z.string()).optional().describe("Required for recommendations: what the change risks or gives up."),
  observation_ids: z.array(z.string()).optional(),
  supports_entry_id: z.string().optional().describe("For a recommendation: the hypothesis entry it acts on."),
  monitoring_criteria: z.array(z.string()).optional().describe("What later evidence would reinforce or overturn this entry, checked at the next reassessment. These are criteria for the future, not claims about the data so far."),
});

async function recordEntry(ctx: ToolContext, e: z.infer<typeof RecordEntry>) {
  if (!ctx.teams.includes(e.team)) throw new ToolError(`team must be one of: ${ctx.teams.join(", ")}`);
  if (e.kind === "hypothesis" && !e.alternatives?.length) throw new ToolError("A hypothesis needs at least one competing explanation in `alternatives`, tested against the data.");
  if (e.kind === "recommendation" && !e.trade_offs?.length) throw new ToolError("A recommendation needs at least one trade-off.");
  const refs = [...e.evidence.map((x) => x.ref), ...(e.alternatives ?? []).flatMap((a) => (a.ref ? [a.ref] : []))];
  const texts = [e.title, e.statement, ...e.evidence.map((x) => x.claim), ...(e.alternatives ?? []).flatMap((a) => [a.hypothesis, a.reason]), ...(e.trade_offs ?? [])];
  guard(ctx, "record_entry", refs, texts);
  if (e.supports_entry_id && !ctx.ledger.some((l) => l.entry_id === e.supports_entry_id) && !ctx.results.has(`entry:${e.supports_entry_id}`))
    throw new ToolError(`supports_entry_id ${e.supports_entry_id} is not a visible ledger entry.`);
  const entryId = `L-${ctx.runId.slice(-4)}-${++ctx.entryCounter.n}`;
  const payload: LedgerPayload = {
    evidence: e.evidence, alternatives: e.alternatives, trade_offs: e.trade_offs,
    observation_ids: e.observation_ids, supports_entry_id: e.supports_entry_id, monitoring_criteria: e.monitoring_criteria,
  };
  const v: Omit<LedgerVersion, "created_at"> = {
    entry_id: entryId, version: 1, run_id: ctx.runId, t: ctx.clock, clock: clockLabel(ctx.clock, ctx.offsets),
    kind: e.kind, status: "active", team: e.team, title: e.title, statement: e.statement, confidence: e.confidence, payload,
    trace_id: ctx.traceId,
  };
  await writeLedger(ctx.sessionId, ctx.matchId, v);
  ledgerSpan(ctx, v, { operation: "create" });
  ctx.results.set(`entry:${entryId}`, { tool: "record_entry", result: v });
  ctx.onLedger({ ...v, created_at: new Date().toISOString() });
  return { entry_id: entryId, version: 1, status: "active" };
}

const ReassessEntry = z.object({
  entry_id: z.string(),
  verdict: z.enum(["reinforced", "revised", "withdrawn", "inconclusive"]).describe("inconclusive: the new evidence is insufficient to reinforce, revise or withdraw."),
  reason: z.string().describe("Why, in 1-3 sentences, grounded in the cited evidence."),
  evidence: z.array(EvidenceRef).min(1),
  revised_statement: z.string().optional().describe("Required when verdict is revised."),
  revised_confidence: z.enum(["low", "medium", "high"]).optional(),
});

async function reassessEntry(ctx: ToolContext, e: z.infer<typeof ReassessEntry>) {
  const entry = ctx.ledger.find((l) => l.entry_id === e.entry_id);
  if (!entry) throw new ToolError(`No visible ledger entry ${e.entry_id}. Only entries from earlier investigations can be reassessed.`);
  if (entry.status === "withdrawn") throw new ToolError(`${e.entry_id} is already withdrawn.`);
  if (e.verdict === "revised" && !e.revised_statement) throw new ToolError("verdict 'revised' needs revised_statement.");
  guard(ctx, "reassess_entry", e.evidence.map((x) => x.ref), [e.reason, e.revised_statement ?? "", ...e.evidence.map((x) => x.claim)]);
  const v: Omit<LedgerVersion, "created_at"> = {
    entry_id: entry.entry_id, version: entry.version + 1, run_id: ctx.runId, t: ctx.clock, clock: clockLabel(ctx.clock, ctx.offsets),
    kind: entry.kind, status: e.verdict, team: entry.team, title: entry.title,
    statement: e.revised_statement ?? entry.statement, confidence: e.revised_confidence ?? entry.confidence,
    payload: {
      ...entry.payload, evidence: e.evidence, reason: e.reason,
      previous_statement: e.verdict === "revised" ? entry.statement : undefined,
    },
    trace_id: ctx.traceId,
  };
  await writeLedger(ctx.sessionId, ctx.matchId, v);
  const first = entry.history[0];
  const prev = entry.history[entry.history.length - 1];
  const link: Reassessment = {
    entry_id: entry.entry_id, verdict: e.verdict, from_version: prev.version, to_version: v.version,
    original_run_id: first.run_id, original_trace_id: first.trace_id ?? "", original_clock: first.clock, original_t: first.t,
    previous_run_id: prev.run_id, previous_trace_id: prev.trace_id ?? "", previous_clock: prev.clock, previous_t: prev.t,
    new_clock: v.clock, new_t: v.t,
  };
  ctx.reassessments.push(link);
  ledgerSpan(ctx, v, { operation: "reassess", ...link });
  startObservation("reassessment", {
    input: {
      original_assessment: { clock: first.clock, kind: first.kind, statement: first.statement, confidence: first.confidence, evidence: first.payload.evidence, monitoring_criteria: first.payload.monitoring_criteria },
      previous_version: { version: prev.version, clock: prev.clock, status: prev.status, statement: prev.statement, confidence: prev.confidence, reason: prev.payload.reason },
      new_evidence: e.evidence.map((x) => ({ ref: x.ref, claim: x.claim, data: evidenceExcerpt(ctx, x.ref) })),
      replay_clock_now: v.clock,
    },
    output: { verdict: e.verdict, reason: e.reason, revised_statement: e.revised_statement, confidence: v.confidence },
    metadata: { entry_id: entry.entry_id, from_version: prev.version, to_version: v.version, original_trace_id: first.trace_id, previous_trace_id: prev.trace_id },
  }, { asType: "span" }).end();
  entry.status = e.verdict; // so a second reassessment in the same run sees the new state
  entry.version = v.version;
  entry.history.push({ ...v, created_at: new Date().toISOString() });
  ctx.onLedger({ ...v, created_at: new Date().toISOString() });
  return { entry_id: entry.entry_id, version: v.version, status: e.verdict };
}

// ---------- registry ----------

type ToolSpec = { description: string; schema: (ctx: ToolContext) => z.ZodType; run: (ctx: ToolContext, input: any) => Promise<unknown>; analytical: boolean };

const SPECS: Record<string, ToolSpec> = {
  match_context: {
    description: "Score, current formation, players on the pitch with positions, bench, substitutions used and cards, as of the current clock.",
    schema: () => z.object({}),
    run: (ctx) => matchContext(ctx),
    analytical: true,
  },
  compare_windows: {
    description: "Deterministic team metrics for two time windows and the change from A to B (share metrics also in percentage points). Use it to test whether a shift is real and how large it is.",
    schema: () => z.object({ window_a: Window, window_b: Window }),
    run: compareWindows,
    analytical: true,
  },
  zone_map: {
    description: "Where on the pitch a team performed an action type in a window: 6 length bands x 3 lanes, counts and shares, in that team's attacking direction.",
    schema: (ctx) => Window.extend({ team: team(ctx), action: z.enum(Object.keys(ACTIONS) as [keyof typeof ACTIONS]) }),
    run: zoneMap,
    analytical: true,
  },
  player_involvement: {
    description: "Per-player involvement for one team in a window: touches, passing, progressive actions, final-third receptions, pressures, defensive actions, ball losses, shots, xG, average position.",
    schema: (ctx) => Window.extend({ team: team(ctx) }),
    run: playerInvolvement,
    analytical: true,
  },
  pass_network: {
    description: "Completed-pass connections (passer -> recipient), average player positions, and passing by position group (GK/DEF/MID/ATT) for one team in a window.",
    schema: (ctx) => Window.extend({ team: team(ctx), min_passes: z.number().int().min(1).max(10).optional() }),
    run: passNetwork,
    analytical: true,
  },
  list_events: {
    description: "Raw events in a window (max 40), optionally filtered by team and event types (e.g. Shot, Pass, Pressure, Substitution, Foul Committed, Dispossessed). Use for specifics, not for counting.",
    schema: (ctx) => Window.extend({ team: team(ctx).optional(), types: z.array(z.string()).optional(), limit: z.number().int().min(1).max(40).optional() }),
    run: listEvents,
    analytical: true,
  },
  freeze_frame: {
    description: "Positions of visible players at one event (StatsBomb 360), for events where list_events shows has_freeze_frame. Use to check shape, e.g. how many opponents were goal-side when a chance was created.",
    schema: () => z.object({ event_id: z.string() }),
    run: freezeFrame,
    analytical: true,
  },
  record_entry: {
    description: "Write a new hypothesis or recommendation to the decision ledger. Evidence must cite result_ids or observation ids; any number in the text must appear in a cited result, or the write is rejected.",
    schema: () => RecordEntry,
    run: recordEntry,
    analytical: false,
  },
  reassess_entry: {
    description: "Reinforce, revise or withdraw an existing ledger entry from an earlier investigation, citing new evidence. Withdrawing a conclusion the data no longer supports is expected, not a failure.",
    schema: () => ReassessEntry,
    run: reassessEntry,
    analytical: false,
  },
};

export function toolDefinitions(ctx: ToolContext): BetaTool[] {
  return Object.entries(SPECS).map(([name, spec]) => {
    const { $schema: _ignored, ...input_schema } = z.toJSONSchema(spec.schema(ctx), { io: "input" }) as Record<string, unknown>;
    void _ignored;
    return { name, description: spec.description, input_schema: input_schema as BetaTool["input_schema"] };
  });
}

/** Validate and run one tool call. Returns the payload for the model and, for analytical tools, the result_id. */
export async function runTool(ctx: ToolContext, name: string, rawInput: unknown) {
  const spec = SPECS[name];
  if (!spec) return { isError: true, content: { error: `Unknown tool ${name}` } };
  const parsed = spec.schema(ctx).safeParse(rawInput ?? {});
  if (!parsed.success) return { isError: true, content: { error: "Invalid input", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) } };
  if (spec.analytical && ctx.budget.max > 0 && ctx.budget.used >= ctx.budget.max)
    return { isError: true, content: { error: `Analytical tool budget of ${ctx.budget.max} calls is used up. Record or reassess with the evidence you have, then write the briefing.` } };
  try {
    if (spec.analytical) ctx.budget.used++;
    const result = await spec.run(ctx, parsed.data);
    if (!spec.analytical) return { isError: false, content: result };
    const resultId = `R${[...ctx.results.keys()].filter((k) => k.startsWith("R")).length + 1}`;
    ctx.results.set(resultId, { tool: name, result });
    return { isError: false, resultId, content: { result_id: resultId, ...(result as object) } };
  } catch (err) {
    if (err instanceof ToolError) return { isError: true, content: { error: err.message } };
    throw err;
  }
}

/** Audit free text (the final briefing) against every result and observation this run could see. Flags, never blocks. */
export function auditNumbers(ctx: ToolContext, text: string) {
  const refs = [...ctx.results.keys(), ...ctx.observations.keys()];
  const checked = [...text.matchAll(/\d+(?:\.\d+)?/g)].filter((m) => {
    const after = text[m.index! + m[0].length] ?? "";
    return after !== "'" && after !== "’" && (m[0].includes(".") || Number(m[0]) > 12);
  }).length;
  const bad = unverified([text], refs, ctx);
  return { checked, traced: checked - bad.length, unverified: bad };
}

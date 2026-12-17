import "server-only";
import { query } from "./clickhouse";
import { BUCKET_S, METRIC_DEFINITIONS, aggregate, bucketCounts, type MetricKey, type TeamWindow } from "./metrics";
import { clockLabel, getMatch } from "./match";

/**
 * Observe stage. Deterministic: same clock in, same observations out. Nothing after `clock` is read.
 * - `fact`: goals, substitutions, cards, formation changes, straight from the event data.
 * - `observation`: a 10-minute window that differs materially from the previous 10 minutes.
 *   Statistical change only. It says nothing about cause.
 */

export type Evidence = {
  metric: MetricKey;
  definition: string;
  team: string;
  window: [number, number];
  prev_window: [number, number];
  window_label: string;
  prev_window_label: string;
  before: number;
  after: number;
  delta: number;
  threshold: number;
  sample: { before: number; after: number; unit: string };
};

export type Observation = {
  id: string;
  kind: "observation" | "fact";
  category: "goal" | "substitution" | "card" | "formation" | "metric_shift";
  t: number;
  clock: string;
  team: string;
  title: string;
  detail: string;
  severity: number;
  evidence?: Evidence;
};

type Rule = {
  metric: MetricKey;
  threshold: number;
  /** Zero-sum share between the two teams: report once, from the side that gained. */
  share?: boolean;
  /** Minimum sample in BOTH windows for the change to count. */
  minSample: (w: TeamWindow) => number;
  sampleUnit: string;
  minSampleValue: number;
  /** Extra condition on the "after" value. */
  floor?: number;
  format: (v: number) => string;
};

const pct = (v: number) => `${Math.round(v * 100)}%`;

// Thresholds set from the Euro 2024 Final 10-minute window distribution (see scripts/tune.ts).
export const RULES: Rule[] = [
  { metric: "possession_share", threshold: 0.15, share: true, minSample: (w) => w.passes, sampleUnit: "passes", minSampleValue: 15, format: pct },
  { metric: "field_tilt", threshold: 0.25, share: true, minSample: (w) => w.final_third_passes, sampleUnit: "final-third passes", minSampleValue: 0, format: pct },
  { metric: "pass_completion", threshold: 0.12, minSample: (w) => w.passes, sampleUnit: "passes", minSampleValue: 20, format: pct },
  { metric: "progressive_actions", threshold: 9, minSample: (w) => w.passes, sampleUnit: "passes", minSampleValue: 0, format: (v) => String(v) },
  { metric: "xg", threshold: 0.2, floor: 0.3, minSample: (w) => w.shots, sampleUnit: "shots", minSampleValue: 0, format: (v) => v.toFixed(2) },
  { metric: "pressures_opp_half", threshold: 9, minSample: (w) => w.pressures, sampleUnit: "pressures", minSampleValue: 0, format: (v) => String(v) },
  { metric: "def_height", threshold: 18, minSample: (w) => w.def_actions, sampleUnit: "defensive actions", minSampleValue: 15, format: (v) => v.toFixed(1) },
];

const LABELS: Record<MetricKey, string> = {
  possession_share: "possession share",
  field_tilt: "field tilt",
  pass_completion: "pass completion",
  progressive_actions: "progressive actions",
  xg: "xG",
  pressures_opp_half: "pressures in the opposition half",
  high_regains: "high regains",
  def_height: "defensive action height",
};

const MAX_PER_CHECKPOINT = 3;
const COOLDOWN_CHECKPOINTS = 2; // same metric/team/direction is not re-flagged within 10 minutes

export async function playerNames(matchId: number): Promise<Map<string, string>> {
  const rows = await query<{ player_name: string; nickname: string }>(
    `SELECT player_name, nickname FROM lineups FINAL WHERE match_id = {m:UInt32}`,
    { m: matchId },
  );
  return new Map(rows.map((r) => [r.player_name, r.nickname || r.player_name]));
}

const formationLabel = (f: number | null) => (f == null ? "?" : String(f).split("").join("-"));

async function detectFacts(matchId: number, clock: number, offsets: number[]): Promise<Observation[]> {
  const names = await playerNames(matchId);
  const nick = (n: string) => names.get(n) ?? n;
  const rows = await query<{
    event_id: string; t: number; type: string; team: string; player: string; outcome: string;
    shot_xg: number | null; sub_replacement: string; card: string; formation: number | null;
  }>(
    `SELECT event_id, t, type, team, player, outcome, shot_xg, sub_replacement, card, formation
     FROM events
     WHERE match_id = {m:UInt32} AND t <= {clock:Float64}
       AND ((type = 'Shot' AND outcome = 'Goal') OR type IN ('Own Goal For', 'Substitution', 'Tactical Shift', 'Starting XI') OR card != '')
     ORDER BY t, idx`,
    { m: matchId, clock },
  );
  const formation = new Map<string, number | null>();
  const out: Observation[] = [];
  for (const r of rows) {
    const t = Number(r.t);
    const base = { id: `fact-${r.event_id}`, kind: "fact" as const, t, clock: clockLabel(t, offsets), team: r.team };
    if (r.type === "Starting XI") {
      formation.set(r.team, r.formation);
    } else if (r.type === "Shot" || r.type === "Own Goal For") {
      out.push({ ...base, category: "goal", severity: 3, title: `Goal: ${r.team}`,
        detail: r.type === "Shot" ? `${nick(r.player)} scores (shot xG ${Number(r.shot_xg ?? 0).toFixed(2)}).` : "Own goal." });
    } else if (r.type === "Substitution") {
      out.push({ ...base, category: "substitution", severity: 2, title: `Substitution: ${r.team}`,
        detail: `${nick(r.player)} off, ${nick(r.sub_replacement)} on.` });
    } else if (r.type === "Tactical Shift") {
      const prev = formation.get(r.team) ?? null;
      formation.set(r.team, r.formation);
      out.push({ ...base, category: "formation", severity: 2, title: `Shape change: ${r.team}`,
        detail: prev === r.formation
          ? `Positional reshuffle recorded; formation stays ${formationLabel(r.formation)}.`
          : `Formation ${formationLabel(prev)} → ${formationLabel(r.formation)}.` });
    } else if (r.card) {
      out.push({ ...base, category: "card", severity: 1, title: `${r.card}: ${r.team}`, detail: `${nick(r.player)} booked.` });
    }
  }
  return out;
}

export async function detect(matchId: number, clock: number) {
  const m = await getMatch(matchId);
  const teams: [string, string] = [m.home_team, m.away_team];
  const offsets = m.period_offsets;
  const [rows, facts] = await Promise.all([bucketCounts(matchId, clock), detectFacts(matchId, clock, offsets)]);

  const lastComplete = Math.floor(clock / BUCKET_S) - 1; // bucket k is complete once (k+1)*BUCKET_S <= clock
  const lastFired = new Map<string, number>();
  const shifts: Observation[] = [];

  for (let k = 3; k <= lastComplete; k++) {
    const cur = aggregate(rows, teams, k - 1, k);
    const prev = aggregate(rows, teams, k - 3, k - 2);
    const win: [number, number] = [(k - 1) * BUCKET_S, (k + 1) * BUCKET_S];
    const prevWin: [number, number] = [(k - 3) * BUCKET_S, (k - 1) * BUCKET_S];
    const at = (k + 1) * BUCKET_S;
    // Comparable windows only: skip when either window mixes first- and second-half play.
    const straddles = (w: [number, number]) => offsets.slice(1).some((o) => o > w[0] && o < w[1]);
    if (straddles(win) || straddles(prevWin)) continue;
    const candidates: (Observation & { key: string })[] = [];

    for (const rule of RULES) {
      for (const team of teams) {
        const a = prev[team][rule.metric];
        const b = cur[team][rule.metric];
        if (a == null || b == null) continue;
        const delta = Math.round((b - a) * 1000) / 1000;
        if (Math.abs(delta) < rule.threshold) continue;
        if (rule.share && delta < 0) continue; // zero-sum: the other team's row reports it
        if (rule.floor != null && b < rule.floor) continue;
        const sb = rule.minSample(prev[team]);
        const sa = rule.minSample(cur[team]);
        if (rule.minSampleValue && (sb < rule.minSampleValue || sa < rule.minSampleValue)) continue;
        const dir = delta > 0 ? "up" : "down";
        const key = `${rule.metric}|${team}|${dir}`;
        const last = lastFired.get(key);
        if (last != null && k - last <= COOLDOWN_CHECKPOINTS) continue;
        const verb = delta > 0 ? "rose" : "fell";
        const wl = `${clockLabel(win[0], offsets)}–${clockLabel(win[1], offsets)}`;
        const pl = `${clockLabel(prevWin[0], offsets)}–${clockLabel(prevWin[1], offsets)}`;
        candidates.push({
          key,
          id: `obs-${at}-${rule.metric}-${team.toLowerCase().replace(/\W+/g, "-")}`,
          kind: "observation",
          category: "metric_shift",
          t: at,
          clock: clockLabel(at, offsets),
          team,
          title: `${team} ${LABELS[rule.metric]} ${verb}: ${rule.format(a)} → ${rule.format(b)}`,
          detail: `Last 10 minutes of play (${wl}) against the previous 10 (${pl}). A statistical change, not an explanation.`,
          severity: Math.round((Math.abs(delta) / rule.threshold) * 100) / 100,
          evidence: {
            metric: rule.metric,
            definition: METRIC_DEFINITIONS[rule.metric],
            team,
            window: win,
            prev_window: prevWin,
            window_label: wl,
            prev_window_label: pl,
            before: a,
            after: b,
            delta,
            threshold: rule.threshold,
            sample: { before: sb, after: sa, unit: rule.sampleUnit },
          },
        });
      }
    }
    candidates.sort((x, y) => y.severity - x.severity);
    for (const { key, ...obs } of candidates.slice(0, MAX_PER_CHECKPOINT)) {
      lastFired.set(key, k);
      shifts.push(obs);
    }
  }

  const observations = [...facts, ...shifts].sort((x, y) => x.t - y.t || y.severity - x.severity);
  return { observations, buckets: rows, teams };
}

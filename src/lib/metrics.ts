import "server-only";
import { query } from "./clickhouse";

/** Deterministic tactical metrics. Every query is bounded by the replay clock: rows with t > clock are never read. */

export const BUCKET_S = 300; // 5 minutes of play

const DEF_TYPES = `('Pressure','Duel','Interception','Ball Recovery','Block','Clearance','Foul Committed')`;

export const METRIC_DEFINITIONS = {
  possession_share: "Share of in-play time (gaps between consecutive events, capped at 15 s) where the team had possession.",
  field_tilt: "Team's share of all passes that ended in the final third (end x >= 80 of 120).",
  pass_completion: "Completed passes / attempted passes.",
  progressive_actions: "Completed passes plus carries that move the ball >= 10 units forward and end in the opposition half (x >= 60).",
  xg: "Sum of StatsBomb expected goals for the team's shots.",
  pressures_opp_half: "Pressure events applied in the opposition half (x >= 60).",
  high_regains: "Ball recoveries and interceptions in the attacking 40% (x >= 72).",
  def_height: "Mean x (0 = own goal line, 120 = opponent's) of defensive actions: pressures, duels, interceptions, recoveries, blocks, clearances, fouls.",
} as const;

export type MetricKey = keyof typeof METRIC_DEFINITIONS;

type RawRow = {
  b: number;
  team: string;
  passes: number;
  passes_completed: number;
  final_third_passes: number;
  progressive_actions: number;
  shots: number;
  xg: number;
  goals: number;
  pressures: number;
  pressures_opp_half: number;
  high_regains: number;
  def_actions: number;
  def_x_sum: number;
};

type PossRow = { b: number; team: string; poss_s: number };

export type BucketRow = RawRow & { poss_s: number };

/** Per-team counts in buckets of `bucket` seconds over (from, min(to, clock)]. */
export async function bucketCounts(
  matchId: number,
  clock: number,
  opts: { from?: number; to?: number; bucket?: number } = {},
): Promise<BucketRow[]> {
  const to = Math.min(opts.to ?? clock, clock);
  const from = opts.from ?? -1;
  const bucket = opts.bucket ?? BUCKET_S;
  const params = { m: matchId, from, to, bucket };

  const counts = query<RawRow>(
    `SELECT intDiv(toUInt32(t), {bucket:UInt32}) AS b, team,
        countIf(type = 'Pass') AS passes,
        countIf(type = 'Pass' AND outcome = 'Complete') AS passes_completed,
        countIf(type = 'Pass' AND end_x >= 80) AS final_third_passes,
        countIf((type = 'Pass' AND outcome = 'Complete' OR type = 'Carry') AND end_x - x >= 10 AND end_x >= 60) AS progressive_actions,
        countIf(type = 'Shot') AS shots,
        round(sumIf(ifNull(shot_xg, 0), type = 'Shot'), 3) AS xg,
        countIf(type = 'Shot' AND outcome = 'Goal' OR type = 'Own Goal For') AS goals,
        countIf(type = 'Pressure') AS pressures,
        countIf(type = 'Pressure' AND x >= 60) AS pressures_opp_half,
        countIf(type IN ('Ball Recovery','Interception') AND x >= 72) AS high_regains,
        countIf(type IN ${DEF_TYPES} AND x IS NOT NULL) AS def_actions,
        round(sumIf(ifNull(x, 0), type IN ${DEF_TYPES}), 1) AS def_x_sum
     FROM events
     WHERE match_id = {m:UInt32} AND t > {from:Float64} AND t <= {to:Float64} AND team != ''
     GROUP BY b, team ORDER BY b, team`,
    params,
  );

  // Possession time: gap to the next event (window function over clock-bounded rows only), credited to the possession team.
  const poss = query<PossRow>(
    `SELECT intDiv(toUInt32(t), {bucket:UInt32}) AS b, possession_team AS team, round(sum(gap), 1) AS poss_s
     FROM (
       SELECT t, possession_team,
         -- clipped at the bucket end so a bucket never depends on anything after it
         least(greatest(least(leadInFrame(t, 1, {to:Float64}) OVER (ORDER BY t, idx ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING),
                              toFloat64((intDiv(toUInt32(t), {bucket:UInt32}) + 1) * {bucket:UInt32})) - t, 0), 15) AS gap
       FROM events
       WHERE match_id = {m:UInt32} AND t <= {to:Float64}
     )
     WHERE t > {from:Float64} AND possession_team != ''
     GROUP BY b, team ORDER BY b, team`,
    params,
  );

  const [c, p] = await Promise.all([counts, poss]);
  const possMap = new Map(p.map((r) => [`${r.b}|${r.team}`, Number(r.poss_s)]));
  return c.map((r) => {
    const row = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === "team" ? v : Number(v)])) as RawRow;
    return { ...row, poss_s: possMap.get(`${r.b}|${r.team}`) ?? 0 };
  });
}

export type TeamWindow = {
  passes: number;
  pass_completion: number | null;
  final_third_passes: number;
  field_tilt: number | null;
  progressive_actions: number;
  shots: number;
  xg: number;
  goals: number;
  pressures: number;
  pressures_opp_half: number;
  high_regains: number;
  def_actions: number;
  def_height: number | null;
  possession_share: number | null;
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Sum buckets in [fromB, toB] (inclusive) and derive ratios. Pure function of already clock-bounded rows. */
export function aggregate(rows: BucketRow[], teams: [string, string], fromB = -Infinity, toB = Infinity) {
  const sel = rows.filter((r) => r.b >= fromB && r.b <= toB);
  const sum = (team: string, k: keyof BucketRow) =>
    sel.filter((r) => r.team === team).reduce((a, r) => a + (r[k] as number), 0);
  const totalFt = teams.reduce((a, tm) => a + sum(tm, "final_third_passes"), 0);
  const totalPoss = teams.reduce((a, tm) => a + sum(tm, "poss_s"), 0);
  const out = {} as Record<string, TeamWindow>;
  for (const tm of teams) {
    const passes = sum(tm, "passes");
    const defActions = sum(tm, "def_actions");
    out[tm] = {
      passes,
      pass_completion: passes ? r3(sum(tm, "passes_completed") / passes) : null,
      final_third_passes: sum(tm, "final_third_passes"),
      field_tilt: totalFt ? r3(sum(tm, "final_third_passes") / totalFt) : null,
      progressive_actions: sum(tm, "progressive_actions"),
      shots: sum(tm, "shots"),
      xg: r3(sum(tm, "xg")),
      goals: sum(tm, "goals"),
      pressures: sum(tm, "pressures"),
      pressures_opp_half: sum(tm, "pressures_opp_half"),
      high_regains: sum(tm, "high_regains"),
      def_actions: defActions,
      def_height: defActions ? Math.round((sum(tm, "def_x_sum") / defActions) * 10) / 10 : null,
      possession_share: totalPoss ? r3(sum(tm, "poss_s") / totalPoss) : null,
    };
  }
  return out;
}

/** Metrics for an arbitrary window (from, to], clamped to the clock. */
export async function windowMetrics(matchId: number, clock: number, teams: [string, string], from: number, to: number) {
  const toClamped = Math.min(to, clock);
  const rows = await bucketCounts(matchId, clock, { from, to: toClamped, bucket: 1_000_000 });
  return { from, to: toClamped, clamped: to > clock, teams: aggregate(rows, teams) };
}

import { query } from "@/lib/clickhouse";
import { detect, playerNames } from "@/lib/detect";
import { clockLabel, DEFAULT_MATCH_ID, getMatch } from "@/lib/match";
import { aggregate, BUCKET_S, METRIC_DEFINITIONS, windowMetrics } from "@/lib/metrics";

type EventRow = {
  event_id: string; t: number; type: string; sub_type: string; outcome: string; team: string; player: string;
  x: number | null; y: number | null; end_x: number | null; end_y: number | null; shot_xg: number | null;
  sub_replacement: string; card: string; under_pressure: number; has_360: number;
};

/** Everything the command centre shows at replay time `t`. Nothing after `t` is read. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const matchId = Number(url.searchParams.get("match") ?? DEFAULT_MATCH_ID);
  const m = await getMatch(matchId);
  const clock = Math.max(0, Math.min(Number(url.searchParams.get("t") ?? 0), m.end_t));
  const teams: [string, string] = [m.home_team, m.away_team];

  const [det, recent, goals, last10, names] = await Promise.all([
    detect(matchId, clock),
    query<EventRow>(
      `SELECT event_id, t, type, sub_type, outcome, team, player, x, y, end_x, end_y, shot_xg, sub_replacement, card, under_pressure, has_360
       FROM events WHERE match_id = {m:UInt32} AND t <= {clock:Float64}
         AND type NOT IN ('Ball Receipt*', 'Starting XI', 'Half Start', 'Half End')
       ORDER BY t DESC, idx DESC LIMIT 80`,
      { m: matchId, clock },
    ),
    query<{ team: string; n: number }>(
      `SELECT team, count() AS n FROM events
       WHERE match_id = {m:UInt32} AND t <= {clock:Float64} AND ((type = 'Shot' AND outcome = 'Goal') OR type = 'Own Goal For')
       GROUP BY team`,
      { m: matchId, clock },
    ),
    windowMetrics(matchId, clock, teams, Math.max(-1, clock - 600), clock),
    playerNames(matchId),
  ]);

  const goalsBy = Object.fromEntries(goals.map((g) => [g.team, Number(g.n)]));
  const series = [...new Set(det.buckets.map((r) => r.b))]
    .sort((a, b) => a - b)
    .map((b) => {
      const w = aggregate(det.buckets, teams, b, b);
      const complete = (b + 1) * BUCKET_S <= clock;
      return {
        b, t_end: (b + 1) * BUCKET_S, label: clockLabel(Math.min((b + 1) * BUCKET_S, clock), m.period_offsets), complete,
        ...Object.fromEntries(teams.map((tm) => [tm, {
          possession_share: w[tm].possession_share, field_tilt: w[tm].field_tilt, xg: w[tm].xg,
          pressures_opp_half: w[tm].pressures_opp_half, pass_completion: w[tm].pass_completion,
        }])),
      };
    });

  return Response.json({
    provenance: `Historical replay, not live: StatsBomb open data. ${m.competition} ${m.season} ${m.stage}, ${m.match_date}, ${m.stadium}.`,
    match: {
      match_id: m.match_id, competition: m.competition, season: m.season, stage: m.stage, match_date: m.match_date,
      stadium: m.stadium, referee: m.referee, home_team: m.home_team, away_team: m.away_team,
      home_manager: m.home_manager, away_manager: m.away_manager, end_t: m.end_t, period_offsets: m.period_offsets,
    },
    clock: { t: clock, label: clockLabel(clock, m.period_offsets), ended: clock >= m.end_t },
    score: { [m.home_team]: goalsBy[m.home_team] ?? 0, [m.away_team]: goalsBy[m.away_team] ?? 0 },
    events: recent.map((e) => ({
      ...e, t: Number(e.t), clock: clockLabel(Number(e.t), m.period_offsets),
      player: names.get(e.player) ?? e.player, sub_replacement: names.get(e.sub_replacement) ?? e.sub_replacement,
    })),
    observations: det.observations,
    metrics: {
      last_10: last10,
      match_to_date: aggregate(det.buckets, teams),
      definitions: METRIC_DEFINITIONS,
    },
    series,
  });
}

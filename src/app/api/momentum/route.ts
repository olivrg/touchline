import { queryWithStats } from "@/lib/clickhouse";
import { clockLabel, DEFAULT_MATCH_ID, getMatch } from "@/lib/match";

const MOMENTUM_SQL = `SELECT team, bucket, bucket_start, bucket_end, passes, final_third_passes, xg, pressures_opp_half, progressive_actions
FROM touchline.team_buckets_5m
WHERE match_id = {m:UInt32} AND bucket_end <= {t:Float64}
ORDER BY bucket, team`;

const PARTIAL_SQL = `SELECT team, count() AS events, countIf(type = 'Pass') AS passes, countIf(type = 'Pass' AND end_x >= 80) AS final_third_passes,
  round(sumIf(ifNull(shot_xg, 0), type = 'Shot'), 3) AS xg, countIf(type = 'Pressure' AND x >= 60) AS pressures_opp_half,
  countIf((type = 'Pass' AND outcome = 'Complete' OR type = 'Carry') AND end_x - x >= 10 AND end_x >= 60) AS progressive_actions
FROM touchline.events
WHERE match_id = {m:UInt32} AND team != '' AND t >= {from:Float64} AND t <= {t:Float64}
GROUP BY team`;

/** Tactical Momentum: complete 5-minute buckets from the materialised view (bucket_end <= t) plus the in-progress bucket from raw events (t <= cursor). */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const matchId = Number(url.searchParams.get("match") ?? DEFAULT_MATCH_ID);
  const m = await getMatch(matchId);
  const t = Math.max(0, Math.min(Number(url.searchParams.get("t") ?? 0), m.end_t));
  const from = Math.floor(t / 300) * 300;
  const [mv, partial] = await Promise.all([
    queryWithStats<Record<string, number | string>>(MOMENTUM_SQL, { m: matchId, t }),
    t > from ? queryWithStats<Record<string, number | string>>(PARTIAL_SQL, { m: matchId, from, t }) : Promise.resolve(null),
  ]);
  const num = (r: Record<string, number | string>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === "team" ? v : Number(v)]));
  return Response.json({
    source: "ClickHouse materialised view touchline.team_buckets_5m (refreshable MV team_buckets_5m_mv)",
    t, clock: clockLabel(t, m.period_offsets), end_t: m.end_t, period_offsets: m.period_offsets,
    teams: [m.home_team, m.away_team],
    buckets: mv.rows.map(num),
    partial: partial ? { bucket_start: from, bucket_end: t, source: "raw events bounded by the replay cursor", rows: partial.rows.map(num) } : null,
    stats: { mv_ms: mv.ms, mv_read_rows: mv.read_rows, partial_ms: partial?.ms ?? 0, partial_read_rows: partial?.read_rows ?? 0 },
    sql: MOMENTUM_SQL,
  });
}

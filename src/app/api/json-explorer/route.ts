import { queryWithStats } from "@/lib/clickhouse";
import { DEFAULT_MATCH_ID } from "@/lib/match";

// Native ClickHouse JSON type: nested path access, filtering and GROUP BY on StatsBomb attributes not normalised into `events`.
const QUERIES = {
  pass_body_part: `SELECT team, doc.pass.body_part.name::String AS body_part, count() AS passes,
  countIf(doc.pass.outcome.name IS NULL) AS completed
FROM touchline.event_docs
WHERE match_id = {m:UInt32} AND t <= {t:Float64} AND type = 'Pass' AND doc.pass.body_part.name IS NOT NULL
GROUP BY team, body_part ORDER BY team, passes DESC`,
  shots_detail: `SELECT team, doc.player.name::String AS player, doc.shot.technique.name::String AS technique,
  doc.shot.body_part.name::String AS body_part, ifNull(doc.shot.first_time::Nullable(Bool), false) AS first_time,
  round(doc.shot.statsbomb_xg::Float64, 3) AS xg, doc.shot.outcome.name::String AS outcome
FROM touchline.event_docs
WHERE match_id = {m:UInt32} AND t <= {t:Float64} AND type = 'Shot'
ORDER BY t`,
} as const;

export async function GET(request: Request) {
  const url = new URL(request.url);
  const params = { m: Number(url.searchParams.get("match") ?? DEFAULT_MATCH_ID), t: Number(url.searchParams.get("t") ?? 0) };
  const out: Record<string, unknown> = {};
  for (const [name, sql] of Object.entries(QUERIES)) {
    try {
      const r = await queryWithStats(sql, params);
      out[name] = { sql, rows: r.rows, ms: r.ms, read_rows: r.read_rows };
    } catch (err) {
      out[name] = { sql, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return Response.json({ source: "touchline.event_docs (native JSON column `doc`)", t: params.t, ...out });
}

import { query } from "@/lib/clickhouse";
import { clockLabel, DEFAULT_MATCH_ID, getMatch } from "@/lib/match";

/** ClickHouse Intelligence Inspector: real counts, real query activity from system.query_log, recent agent runs. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const matchId = Number(url.searchParams.get("match") ?? DEFAULT_MATCH_ID);
  const session = url.searchParams.get("session") ?? "default";
  const t = Number(url.searchParams.get("t") ?? 0);
  const m = await getMatch(matchId);
  const t0 = performance.now();
  const [counts, ledger, queries, runs, mvStatus, mvQueries] = await Promise.all([
    query<Record<string, number>>(
      `SELECT
         (SELECT count() FROM events WHERE match_id = {m:UInt32}) AS match_events,
         (SELECT count() FROM events WHERE match_id = {m:UInt32} AND t <= {t:Float64}) AS events_visible_now,
         (SELECT count() FROM frame_areas WHERE match_id = {m:UInt32}) AS freeze_frames,
         (SELECT count() FROM freeze_frames WHERE match_id = {m:UInt32}) AS player_observations,
         (SELECT uniqExact(type) FROM events WHERE match_id = {m:UInt32}) AS event_types,
         (SELECT count() FROM agent_steps WHERE session_id = {s:String}) AS agent_steps,
         (SELECT count() FROM agent_runs WHERE session_id = {s:String}) AS agent_runs`,
      { m: matchId, t, s: session },
    ),
    query<{ entries: number; revisions: number; withdrawn: number }>(
      `SELECT uniqExact(entry_id) AS entries, count() AS revisions, countIf(status = 'withdrawn') AS withdrawn
       FROM ledger WHERE session_id = {s:String} AND match_id = {m:UInt32} AND t <= {t:Float64}`,
      { s: session, m: matchId, t },
    ),
    query<{ at: string; ms: number; read_rows: number; result_rows: number; sql: string }>(
      `SELECT formatDateTime(event_time, '%H:%i:%S') AS at, query_duration_ms AS ms, read_rows, result_rows,
              substring(replaceRegexpAll(query, '\\s+', ' '), 1, 160) AS sql
       FROM system.query_log
       WHERE type = 'QueryFinish' AND query_kind = 'Select' AND has(databases, 'touchline')
         AND query NOT ILIKE '%system.query_log%' AND event_time > now() - INTERVAL 1 HOUR
       ORDER BY event_time_microseconds DESC LIMIT 14`,
    ).catch(() => []),
    query<Record<string, string | number>>(
      `SELECT run_id, round(t, 1) AS t, trigger_type, duration_ms, tool_calls, input_tokens, output_tokens, cache_read_tokens,
              validation_rejections, audit_checked, audit_traced, trace_id, langfuse_status, formatDateTime(created_at, '%H:%i:%S') AS at
       FROM agent_runs WHERE session_id = {s:String} ORDER BY created_at DESC LIMIT 10`,
      { s: session },
    ),
    query<Record<string, string | number>>(
      `SELECT view, status, toString(last_success_time) AS last_success_time, toString(next_refresh_time) AS next_refresh_time, written_rows,
              (SELECT count() FROM touchline.team_buckets_5m) AS target_rows
       FROM system.view_refreshes WHERE database = 'touchline'`,
    ).catch(() => []),
    query<{ at: string; ms: number; read_rows: number; result_rows: number; sql: string }>(
      `SELECT formatDateTime(event_time, '%H:%i:%S') AS at, query_duration_ms AS ms, read_rows, result_rows,
              substring(replaceRegexpAll(query, '\\s+', ' '), 1, 200) AS sql
       FROM system.query_log
       WHERE type = 'QueryFinish' AND (query ILIKE '%team_buckets_5m%' OR query ILIKE '%event_docs%') AND query NOT ILIKE '%system.query_log%'
         AND query NOT ILIKE '%view_refreshes%' AND event_time > now() - INTERVAL 1 HOUR
       ORDER BY event_time_microseconds DESC LIMIT 8`,
    ).catch(() => []),
  ]);
  return Response.json({
    snapshot: { t, clock: clockLabel(t, m.period_offsets), match: `${m.home_team} v ${m.away_team}, ${m.competition} ${m.stage}` },
    counts: Object.fromEntries(Object.entries(counts[0] ?? {}).map(([k, v]) => [k, Number(v)])),
    ledger: { entries: Number(ledger[0]?.entries ?? 0), revisions: Number(ledger[0]?.revisions ?? 0), withdrawn: Number(ledger[0]?.withdrawn ?? 0) },
    recent_queries: queries.map((q) => ({ ...q, ms: Number(q.ms), read_rows: Number(q.read_rows), result_rows: Number(q.result_rows) })),
    runs: runs.map((r) => ({ ...r, t_label: clockLabel(Number(r.t), m.period_offsets) })),
    materialized_view: mvStatus[0] ?? null,
    mv_queries: mvQueries.map((q) => ({ ...q, ms: Number(q.ms), read_rows: Number(q.read_rows), result_rows: Number(q.result_rows) })),
    inspector_query_ms: Math.round(performance.now() - t0),
    capabilities: [
      "Temporal: every query bounded by the replay clock (t <= clock); rolling 10-minute windows from 5-minute buckets",
      "Window functions: possession time via leadInFrame over clock-bounded events",
      "Spatial: 6 x 3 zone grids, pass networks and average positions from event x/y",
      "StatsBomb 360: freeze-frame player positions joined to events",
      "Memory: append-only decision ledger and full agent trace (agent_steps, agent_runs)",
      "Materialised view: refreshable MV team_buckets_5m_mv → team_buckets_5m (GROUP BY match, team, 5-minute bucket); readers only see buckets with bucket_end <= clock",
      "Native JSON: event_docs.doc (JSON type) with nested path filters and GROUP BY on StatsBomb attributes",
    ],
  });
}

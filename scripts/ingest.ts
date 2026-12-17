/* eslint-disable @typescript-eslint/no-explicit-any */
// Load one StatsBomb open-data match (events, lineups, 360 frames) into ClickHouse.
// Usage: pnpm ingest [match_id] [competition_id] [season_id]   (default: Euro 2024 Final)
import { createClient } from "@clickhouse/client";
import fs from "node:fs/promises";
import path from "node:path";

const MATCH_ID = Number(process.argv[2] ?? 3943043);
const COMP_ID = Number(process.argv[3] ?? 55);
const SEASON_ID = Number(process.argv[4] ?? 282);
const BASE = "https://raw.githubusercontent.com/statsbomb/open-data/master/data";
const CACHE = path.join(process.cwd(), "data", "statsbomb");

const ch = createClient({
  url: process.env.CLICKHOUSE_URL ?? "http://localhost:8123",
  username: process.env.CLICKHOUSE_USER ?? "default",
  password: process.env.CLICKHOUSE_PASSWORD ?? "",
});

async function fetchJson(rel: string): Promise<any> {
  const file = path.join(CACHE, rel);
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    const res = await fetch(`${BASE}/${rel}`);
    if (!res.ok) throw new Error(`fetch ${rel}: ${res.status}`);
    const text = await res.text();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return JSON.parse(text);
  }
}

const tsSeconds = (ts: string) => {
  const [h, m, s] = ts.split(":");
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};
const flag = (v: unknown) => (v ? 1 : 0);
const xy = (loc: any, i: number): number | null => (Array.isArray(loc) && loc[i] != null ? loc[i] : null);

function outcomeOf(e: any): string {
  const typeKey: Record<string, string> = {
    Pass: "pass", Shot: "shot", Dribble: "dribble", Duel: "duel", Interception: "interception",
    "Goal Keeper": "goalkeeper", "50/50": "50_50", "Ball Receipt*": "ball_receipt",
  };
  const k = typeKey[e.type.name];
  if (!k) return "";
  const o = e[k]?.outcome?.name;
  if (o) return o;
  return e.type.name === "Pass" || e.type.name === "Ball Receipt*" ? "Complete" : "";
}

async function main() {
  const schema = await fs.readFile(path.join(process.cwd(), "db", "schema.sql"), "utf8");
  for (const stmt of schema.split(";").map((s) => s.replace(/^\s*--.*$/gm, "").trim()).filter(Boolean)) {
    await ch.command({ query: stmt });
  }

  const [matches, events, lineups, frames] = await Promise.all([
    fetchJson(`matches/${COMP_ID}/${SEASON_ID}.json`),
    fetchJson(`events/${MATCH_ID}.json`),
    fetchJson(`lineups/${MATCH_ID}.json`),
    fetchJson(`three-sixty/${MATCH_ID}.json`).catch(() => []),
  ]);
  const m = matches.find((x: any) => x.match_id === MATCH_ID);
  if (!m) throw new Error(`match ${MATCH_ID} not in competition ${COMP_ID}/${SEASON_ID}`);

  // Monotonic clock: each period starts where the previous period's last event ended.
  const periods = [...new Set<number>(events.map((e: any) => e.period))].sort((a, b) => a - b);
  const periodEnd = new Map<number, number>();
  for (const e of events) periodEnd.set(e.period, Math.max(periodEnd.get(e.period) ?? 0, tsSeconds(e.timestamp)));
  const offsets = new Map<number, number>();
  let acc = 0;
  for (const p of periods) { offsets.set(p, acc); acc += periodEnd.get(p)!; }
  const tOf = (e: any) => offsets.get(e.period)! + tsSeconds(e.timestamp);

  const frameIds = new Set<string>(frames.map((f: any) => f.event_uuid));
  const eventT = new Map<string, number>();

  const eventRows = events.map((e: any) => {
    const t = tOf(e);
    eventT.set(e.id, t);
    const end = e.pass?.end_location ?? e.carry?.end_location ?? e.shot?.end_location ?? e.goalkeeper?.end_location;
    return {
      match_id: MATCH_ID,
      event_id: e.id,
      idx: e.index,
      period: e.period,
      t,
      minute: e.minute,
      second: e.second,
      type: e.type.name,
      sub_type: e.pass?.type?.name ?? e.shot?.type?.name ?? e.duel?.type?.name ?? e.goalkeeper?.type?.name ?? "",
      outcome: outcomeOf(e),
      team: e.team?.name ?? "",
      possession: e.possession,
      possession_team: e.possession_team?.name ?? "",
      play_pattern: e.play_pattern?.name ?? "",
      player: e.player?.name ?? "",
      player_id: e.player?.id ?? 0,
      position: e.position?.name ?? "",
      x: xy(e.location, 0), y: xy(e.location, 1),
      end_x: xy(end, 0), end_y: xy(end, 1),
      under_pressure: flag(e.under_pressure),
      counterpress: flag(e.counterpress),
      duration: e.duration ?? 0,
      pass_length: e.pass?.length ?? null,
      pass_height: e.pass?.height?.name ?? "",
      pass_recipient: e.pass?.recipient?.name ?? "",
      pass_cross: flag(e.pass?.cross),
      pass_through: flag(e.pass?.technique?.name === "Through Ball"),
      pass_switch: flag(e.pass?.switch),
      pass_shot_assist: flag(e.pass?.shot_assist),
      pass_goal_assist: flag(e.pass?.goal_assist),
      shot_xg: e.shot?.statsbomb_xg ?? null,
      shot_body_part: e.shot?.body_part?.name ?? "",
      card: e.bad_behaviour?.card?.name ?? e.foul_committed?.card?.name ?? "",
      sub_replacement: e.substitution?.replacement?.name ?? "",
      formation: e.tactics?.formation ?? null,
      related_events: e.related_events ?? [],
      has_360: flag(frameIds.has(e.id)),
      raw: JSON.stringify(e),
    };
  });

  const ffRows: any[] = [];
  const areaRows: any[] = [];
  for (const f of frames) {
    const t = eventT.get(f.event_uuid);
    if (t == null) continue;
    areaRows.push({ match_id: MATCH_ID, event_id: f.event_uuid, t, visible_area: f.visible_area ?? [] });
    for (const p of f.freeze_frame ?? []) {
      ffRows.push({
        match_id: MATCH_ID, event_id: f.event_uuid, t,
        teammate: flag(p.teammate), actor: flag(p.actor), keeper: flag(p.keeper),
        x: p.location[0], y: p.location[1],
      });
    }
  }

  const lineupRows = lineups.flatMap((team: any) =>
    team.lineup.map((p: any) => {
      const first = p.positions?.[0];
      return {
        match_id: MATCH_ID,
        team: team.team_name,
        player_id: p.player_id,
        player_name: p.player_name,
        nickname: p.player_nickname ?? "",
        jersey: p.jersey_number,
        starter: flag(first?.start_reason === "Starting XI"),
        start_position: first?.start_reason === "Starting XI" ? first.position : "",
        positions: JSON.stringify(p.positions ?? []),
        cards: JSON.stringify(p.cards ?? []),
      };
    }),
  );

  const matchRow = {
    match_id: MATCH_ID,
    competition: m.competition.competition_name,
    season: m.season.season_name,
    stage: m.competition_stage?.name ?? "",
    match_date: m.match_date,
    kick_off: m.kick_off ?? "",
    stadium: m.stadium?.name ?? "",
    referee: m.referee?.name ?? "",
    home_team: m.home_team.home_team_name,
    away_team: m.away_team.away_team_name,
    home_score: m.home_score,
    away_score: m.away_score,
    home_manager: m.home_team.managers?.[0]?.name ?? "",
    away_manager: m.away_team.managers?.[0]?.name ?? "",
    period_offsets: periods.map((p) => offsets.get(p)!),
    data_source: "StatsBomb open data (historical replay)",
  };

  // Idempotent reload of this match.
  for (const table of ["events", "freeze_frames", "frame_areas", "lineups", "matches"]) {
    await ch.command({ query: `DELETE FROM touchline.${table} WHERE match_id = ${MATCH_ID}` }).catch(() => {});
  }
  const insert = (table: string, values: any[]) =>
    ch.insert({ table: `touchline.${table}`, values, format: "JSONEachRow" });
  await insert("matches", [matchRow]);
  await insert("events", eventRows);
  await insert("freeze_frames", ffRows);
  await insert("frame_areas", areaRows);
  await insert("lineups", lineupRows);
  // Native JSON companion table and the refreshable materialised view (refresh replaces its target, so no duplicates).
  await ch.command({ query: `DELETE FROM touchline.event_docs WHERE match_id = ${MATCH_ID}` }).catch(() => {});
  await ch.command({ query: `INSERT INTO touchline.event_docs SELECT match_id, event_id, t, type, team, CAST(raw, 'JSON') FROM touchline.events WHERE match_id = ${MATCH_ID}` });
  await ch.command({ query: "SYSTEM REFRESH VIEW touchline.team_buckets_5m_mv" });
  await ch.command({ query: "SYSTEM WAIT VIEW touchline.team_buckets_5m_mv" });

  // Verify against source.
  const count = async (table: string) => {
    const rs = await ch.query({ query: `SELECT count() AS n FROM touchline.${table} WHERE match_id = ${MATCH_ID}`, format: "JSONEachRow" });
    return Number(((await rs.json()) as any[])[0].n);
  };
  const expected: Record<string, number> = {
    events: events.length,
    event_docs: events.length,
    freeze_frames: ffRows.length,
    frame_areas: areaRows.length,
    lineups: lineupRows.length,
    matches: 1,
  };
  let ok = true;
  for (const [table, n] of Object.entries(expected)) {
    const got = await count(table);
    console.log(`${got === n ? "OK " : "BAD"} ${table}: ${got} rows (source ${n})`);
    ok &&= got === n;
  }
  console.log(`${m.home_team.home_team_name} ${m.home_score}-${m.away_score} ${m.away_team.away_team_name}, ${m.match_date}; periods ${periods.join(",")}, offsets ${periods.map((p) => offsets.get(p)!.toFixed(1)).join(",")}s`);
  await ch.close();
  if (!ok) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await ch.close();
  process.exit(1);
});

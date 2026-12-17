import "server-only";
import { query } from "./clickhouse";

export const DEFAULT_MATCH_ID = 3943043; // UEFA Euro 2024 Final, Spain v England

export type MatchInfo = {
  match_id: number;
  competition: string;
  season: string;
  stage: string;
  match_date: string;
  stadium: string;
  referee: string;
  home_team: string;
  away_team: string;
  home_manager: string;
  away_manager: string;
  period_offsets: number[];
  data_source: string;
  end_t: number;
};

const cache = new Map<number, MatchInfo>();

export async function getMatch(matchId = DEFAULT_MATCH_ID): Promise<MatchInfo> {
  const hit = cache.get(matchId);
  if (hit) return hit;
  // Final score deliberately not selected: the UI derives the score from goals up to the replay clock.
  const [m] = await query<MatchInfo>(
    `SELECT match_id, competition, season, stage, toString(match_date) AS match_date, stadium, referee,
            home_team, away_team, home_manager, away_manager, period_offsets, data_source,
            (SELECT max(t) FROM events WHERE match_id = {m:UInt32}) AS end_t
     FROM matches FINAL WHERE match_id = {m:UInt32}`,
    { m: matchId },
  );
  if (!m) throw new Error(`match ${matchId} not loaded; run pnpm ingest`);
  cache.set(matchId, m);
  return m;
}

/** Match clock label for monotonic play-time t, e.g. "1H 23:05", "2H 67:40". */
export function clockLabel(t: number, offsets: number[]): string {
  let period = 1;
  for (let i = 0; i < offsets.length; i++) if (t >= offsets[i]) period = i + 1;
  const elapsed = Math.max(0, t - offsets[period - 1]);
  const base = [0, 45, 90, 105][period - 1] ?? 0;
  const total = base * 60 + elapsed;
  const mm = Math.floor(total / 60);
  const ss = Math.floor(total % 60);
  return `${period}H ${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

export function minuteOf(t: number, offsets: number[]): number {
  let period = 1;
  for (let i = 0; i < offsets.length; i++) if (t >= offsets[i]) period = i + 1;
  const base = [0, 45, 90, 105][period - 1] ?? 0;
  return base + Math.floor(Math.max(0, t - offsets[period - 1]) / 60);
}

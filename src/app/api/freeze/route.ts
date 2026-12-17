import { query } from "@/lib/clickhouse";
import { playerNames } from "@/lib/detect";
import { clockLabel, DEFAULT_MATCH_ID, getMatch } from "@/lib/match";

/** StatsBomb 360 freeze frame for one event, only if the event is at or before replay time t. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const matchId = Number(url.searchParams.get("match") ?? DEFAULT_MATCH_ID);
  const t = Number(url.searchParams.get("t") ?? 0);
  const eventId = url.searchParams.get("event") ?? "";
  const m = await getMatch(matchId);
  const [ev] = await query<{ event_id: string; t: number; type: string; team: string; player: string; x: number; y: number; outcome: string }>(
    `SELECT event_id, t, type, team, player, x, y, outcome FROM events WHERE match_id = {m:UInt32} AND event_id = {e:String} AND t <= {t:Float64}`,
    { m: matchId, e: eventId, t },
  );
  if (!ev) return Response.json({ error: "event not visible at this clock" }, { status: 404 });
  const players = await query<{ teammate: number; actor: number; keeper: number; x: number; y: number }>(
    `SELECT teammate, actor, keeper, x, y FROM freeze_frames WHERE match_id = {m:UInt32} AND event_id = {e:String}`,
    { m: matchId, e: eventId },
  );
  if (!players.length) return Response.json({ error: "no freeze frame for this event" }, { status: 404 });
  const names = await playerNames(matchId);
  const opp = players.filter((p) => !p.teammate);
  return Response.json({
    tool: "freeze_frame",
    result: {
      event: { event_id: ev.event_id, clock: clockLabel(Number(ev.t), m.period_offsets), type: ev.type, team: ev.team, player: names.get(ev.player) ?? ev.player, x: ev.x, y: ev.y, outcome: ev.outcome || undefined },
      visible_teammates: players.length - opp.length,
      visible_opponents: opp.length,
      opponents_goal_side_of_ball: opp.filter((p) => Number(p.x) > Number(ev.x)).length,
      players: players.map((p) => ({ team: p.teammate ? ev.team : "opponent", actor: !!p.actor, keeper: !!p.keeper, x: Number(p.x), y: Number(p.y) })),
    },
  });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

export const HOME_COLOR = "#ef4444";
export const AWAY_COLOR = "#60a5fa";

type Pt = [number, number];

/** Everything is drawn in display space: home team attacks left → right, away team mirrored. */
export function Pitch({
  home,
  away,
  events,
  evidence,
}: {
  home: string;
  away: string;
  events: any[];
  evidence: { tool: string; result: any } | null;
}) {
  const color = (team: string) => (team === home ? HOME_COLOR : AWAY_COLOR);
  const toD = (team: string, x: number, y: number): Pt => (team === home ? [x, y] : [120 - x, 80 - y]);

  let overlay: React.ReactNode = null;
  let caption = "Last 90 seconds of play: passes, carries, shots (size = xG), pressures";

  if (evidence?.tool === "zone_map") {
    const r = evidence.result;
    const max = Math.max(1, ...r.grid_lane_by_col.flat());
    const cells: React.ReactNode[] = [];
    r.grid_lane_by_col.forEach((lane: number[], li: number) =>
      lane.forEach((n: number, ci: number) => {
        const x0 = ci * 20;
        const y0 = li * (80 / 3);
        const [ax, ay] = toD(r.team, x0, y0);
        const [bx, by] = toD(r.team, x0 + 20, y0 + 80 / 3);
        const x = Math.min(ax, bx), y = Math.min(ay, by);
        cells.push(
          <g key={`${li}-${ci}`}>
            <rect x={x} y={y} width={20} height={80 / 3} fill={color(r.team)} fillOpacity={0.08 + 0.72 * (n / max)} stroke="#0b0f14" strokeWidth={0.3} />
            <text x={x + 10} y={y + 80 / 6 + 1.5} textAnchor="middle" fontSize={4} fill="#fff" fontWeight={600}>{n}</text>
          </g>,
        );
      }),
    );
    overlay = <g>{cells}</g>;
    caption = `${r.team} · ${r.action.replace(/_/g, " ")} · ${r.window} · total ${r.total}`;
  } else if (evidence?.tool === "freeze_frame") {
    const r = evidence.result;
    const team = r.event.team;
    const opp = team === home ? away : home;
    overlay = (
      <g>
        {r.players.map((p: any, i: number) => {
          const [x, y] = toD(team, p.x, p.y);
          const c = p.team === "opponent" ? color(opp) : color(team);
          return <circle key={i} cx={x} cy={y} r={p.actor ? 1.9 : 1.4} fill={c} stroke={p.actor ? "#facc15" : p.keeper ? "#a3e635" : "#0b0f14"} strokeWidth={p.actor || p.keeper ? 0.6 : 0.3} />;
        })}
      </g>
    );
    caption = `StatsBomb 360 freeze frame · ${r.event.clock} · ${r.event.type} by ${r.event.player} (${team}) · ${r.visible_teammates} teammates, ${r.visible_opponents} opponents visible · yellow ring = actor`;
  } else if (evidence?.tool === "pass_network") {
    const r = evidence.result;
    const pos = new Map<string, Pt>(r.nodes.map((n: any) => [n.player, toD(r.team, n.avg_x, n.avg_y)]));
    const maxE = Math.max(1, ...r.edges.map((e: any) => e.completed_passes));
    overlay = (
      <g>
        {r.edges.map((e: any, i: number) => {
          const a = pos.get(e.passer), b = pos.get(e.recipient);
          if (!a || !b) return null;
          return <line key={i} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke={color(r.team)} strokeOpacity={0.35 + 0.5 * (e.completed_passes / maxE)} strokeWidth={0.3 + 1.6 * (e.completed_passes / maxE)} />;
        })}
        {r.nodes.map((n: any) => {
          const [x, y] = pos.get(n.player)!;
          return (
            <g key={n.player}>
              <circle cx={x} cy={y} r={1.2 + Math.min(2.2, n.involvements / 25)} fill={color(r.team)} stroke="#0b0f14" strokeWidth={0.3} />
              <text x={x} y={y - 3} textAnchor="middle" fontSize={2.4} fill="#e5e7eb">{n.player.split(" ").slice(-1)[0]}</text>
            </g>
          );
        })}
      </g>
    );
    caption = `${r.team} pass network · ${r.window} · edges ≥ 2 completed passes`;
  } else {
    const list = evidence?.tool === "list_events" ? evidence.result.events : events;
    if (evidence?.tool === "list_events") caption = `Events · ${evidence.result.window} · ${evidence.result.count} shown`;
    overlay = (
      <g>
        {list.filter((e: any) => e.x != null).map((e: any, i: number) => {
          const [x, y] = toD(e.team, e.x, e.y);
          const c = color(e.team);
          if (e.type === "Shot") {
            const r = 1.2 + 5 * Math.sqrt(e.xg ?? e.shot_xg ?? 0.02);
            return <circle key={i} cx={x} cy={y} r={r} fill={c} fillOpacity={0.35} stroke={e.outcome === "Goal" ? "#facc15" : c} strokeWidth={0.6} />;
          }
          if ((e.type === "Pass" || e.type === "Carry") && e.end_x != null) {
            const [ex, ey] = toD(e.team, e.end_x, e.end_y);
            return <line key={i} x1={x} y1={y} x2={ex} y2={ey} stroke={c} strokeWidth={0.45} strokeOpacity={e.outcome && e.outcome !== "Complete" ? 0.35 : 0.85} strokeDasharray={e.type === "Carry" ? "1 0.8" : undefined} markerEnd="url(#arrow)" />;
          }
          if (e.type === "Pressure") return <path key={i} d={`M${x - 0.8},${y - 0.8}L${x + 0.8},${y + 0.8}M${x + 0.8},${y - 0.8}L${x - 0.8},${y + 0.8}`} stroke={c} strokeWidth={0.4} />;
          return <circle key={i} cx={x} cy={y} r={0.6} fill={c} fillOpacity={0.7} />;
        })}
      </g>
    );
  }

  return (
    <div>
      <svg viewBox="-3 -3 126 86" className="mx-auto block max-h-[40vh] w-full rounded-md" style={{ background: "#0f2a1c" }}>
        <defs>
          <marker id="arrow" viewBox="0 0 6 6" refX="5" refY="3" markerWidth="3" markerHeight="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 z" fill="#e5e7eb" fillOpacity={0.6} />
          </marker>
        </defs>
        {Array.from({ length: 12 }).map((_, i) => (
          <rect key={i} x={i * 10} y={0} width={10} height={80} fill={i % 2 ? "#123222" : "#0f2a1c"} />
        ))}
        <g fill="none" stroke="#e5e7eb" strokeOpacity={0.45} strokeWidth={0.35}>
          <rect x={0} y={0} width={120} height={80} />
          <line x1={60} y1={0} x2={60} y2={80} />
          <circle cx={60} cy={40} r={10} />
          <rect x={0} y={18} width={18} height={44} />
          <rect x={102} y={18} width={18} height={44} />
          <rect x={0} y={30} width={6} height={20} />
          <rect x={114} y={30} width={6} height={20} />
          <rect x={-2} y={36} width={2} height={8} />
          <rect x={120} y={36} width={2} height={8} />
        </g>
        {overlay}
        <text x={2} y={-0.6} fontSize={2.6} fill={HOME_COLOR}>{home} attack →</text>
        <text x={118} y={-0.6} fontSize={2.6} fill={AWAY_COLOR} textAnchor="end">← {away} attack</text>
      </svg>
      <div className="mt-1 text-[11px] text-slate-400">{caption}</div>
    </div>
  );
}

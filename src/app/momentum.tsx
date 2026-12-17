/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import { useEffect, useState } from "react";
import { AWAY_COLOR, HOME_COLOR } from "./pitch";

const METRICS = {
  field_tilt: { label: "Field tilt", unit: "% of final-third passes, per 5 min", kind: "share" },
  pressures_opp_half: { label: "Opp-half pressures", unit: "count per 5 min", kind: "count" },
  xg: { label: "xG", unit: "xG per 5 min", kind: "count" },
  xg_cum: { label: "Cumulative xG", unit: "running total", kind: "cumulative" },
} as const;
type Key = keyof typeof METRICS;

/** Tactical Momentum: 5-minute series from the ClickHouse materialised view, never past the replay cursor. */
export function Momentum({ t, markers }: { t: number; markers: { t: number; label: string }[] }) {
  const [metric, setMetric] = useState<Key>("field_tilt");
  const [data, setData] = useState<any>(null);
  useEffect(() => {
    const id = setTimeout(() => fetch(`/api/momentum?t=${t}`).then((r) => r.json()).then(setData).catch(() => {}), 150);
    return () => clearTimeout(id);
  }, [t]);
  if (!data) return null;
  const [home, away] = data.teams as [string, string];
  const W = 640, H = 92, P = 22;
  const end = data.end_t as number;
  const x = (tt: number) => P + (tt / end) * (W - P - 6);
  const rows: any[] = data.buckets;
  const ends = [...new Set(rows.map((r) => r.bucket_end))].sort((a, b) => a - b);
  const get = (team: string, e: number) => rows.find((r) => r.team === team && r.bucket_end === e);
  const series = (team: string) => {
    let cum = 0;
    return ends.map((e) => {
      const r = get(team, e), o = get(team === home ? away : home, e);
      let v: number | null = null;
      if (metric === "field_tilt") { const tot = (r?.final_third_passes ?? 0) + (o?.final_third_passes ?? 0); v = tot ? (r?.final_third_passes ?? 0) / tot : null; }
      else if (metric === "pressures_opp_half") v = r?.pressures_opp_half ?? 0;
      else if (metric === "xg") v = r?.xg ?? 0;
      else { cum += r?.xg ?? 0; v = cum; }
      return { e, v };
    });
  };
  const sh = series(home), sa = series(away);
  const vals = [...sh, ...sa].map((p) => p.v ?? 0);
  const max = METRICS[metric].kind === "share" ? 1 : Math.max(0.1, ...vals);
  const y = (v: number) => H - 14 - (v / max) * (H - 24);
  const path = (s: { e: number; v: number | null }[]) => s.filter((p) => p.v != null).map((p, i) => `${i ? "L" : "M"}${x(p.e)},${y(p.v!)}`).join("");
  const fmt = (v: number) => (METRICS[metric].kind === "share" ? `${Math.round(v * 100)}%` : metric.startsWith("xg") ? v.toFixed(2) : String(v));
  const half = data.period_offsets?.[1];
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60 px-2 py-1.5">
      <div className="mb-0.5 flex items-center gap-2 text-[11px]">
        <span className="font-semibold uppercase tracking-[0.14em] text-slate-400">Tactical momentum</span>
        {(Object.keys(METRICS) as Key[]).map((k) => (
          <button key={k} onClick={() => setMetric(k)} className={`rounded px-1.5 py-px ${metric === k ? "bg-yellow-500/20 text-yellow-200" : "text-slate-400 hover:text-slate-200"}`}>{METRICS[k].label}</button>
        ))}
        <span className="ml-auto text-[10px] text-slate-500">{METRICS[metric].unit} · source: ClickHouse materialised aggregates ({data.stats.mv_ms} ms)</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full">
        {METRICS[metric].kind === "share" && <line x1={P} x2={W - 6} y1={y(0.5)} y2={y(0.5)} stroke="#475569" strokeDasharray="2 3" strokeWidth={0.6} />}
        {half && <line x1={x(half)} x2={x(half)} y1={4} y2={H - 14} stroke="#334155" strokeWidth={0.8} />}
        {half && <text x={x(half) + 2} y={10} fontSize={7} fill="#64748b">HT</text>}
        {markers.filter((m) => m.t <= t).map((m, i) => (
          <g key={i}><line x1={x(m.t)} x2={x(m.t)} y1={4} y2={H - 14} stroke="#a78bfa" strokeOpacity={0.6} strokeDasharray="1 2" /><text x={x(m.t)} y={H - 4} fontSize={7} fill="#a78bfa" textAnchor="middle">{m.label}</text></g>
        ))}
        <path d={path(sh)} fill="none" stroke={HOME_COLOR} strokeWidth={1.6} />
        <path d={path(sa)} fill="none" stroke={AWAY_COLOR} strokeWidth={1.6} />
        {[...sh.map((p) => ({ ...p, c: HOME_COLOR })), ...sa.map((p) => ({ ...p, c: AWAY_COLOR }))].filter((p) => p.v != null).map((p, i) => (
          <circle key={i} cx={x(p.e)} cy={y(p.v!)} r={1.8} fill={p.c}><title>{fmt(p.v!)}</title></circle>
        ))}
        <line x1={x(t)} x2={x(t)} y1={2} y2={H - 14} stroke="#a3e635" strokeWidth={1} />
        <text x={Math.min(x(t) + 2, W - 60)} y={8} fontSize={7} fill="#a3e635">cursor {data.clock}</text>
        <text x={2} y={y(max) + 3} fontSize={7} fill="#64748b">{fmt(max)}</text>
        <text x={2} y={H - 14} fontSize={7} fill="#64748b">0</text>
        {[0, 15, 30, 45].map((mm) => <text key={mm} x={x(mm * 60)} y={H - 4} fontSize={7} fill="#475569">{mm}&apos;</text>)}
        {half && [60, 75, 90].map((mm) => <text key={mm} x={x(half + (mm - 45) * 60)} y={H - 4} fontSize={7} fill="#475569">{mm}&apos;</text>)}
      </svg>
      <div className="flex gap-3 text-[10px] text-slate-500">
        <span style={{ color: HOME_COLOR }}>● {home}</span><span style={{ color: AWAY_COLOR }}>● {away}</span>
        <span className="text-violet-300">┊ Claude investigation / ledger change</span>
        <span>Only complete 5-minute buckets before the cursor are plotted{data.partial ? `; the in-progress bucket is ${data.partial.source}` : ""}.</span>
      </div>
    </div>
  );
}

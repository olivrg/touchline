/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Momentum } from "./momentum";
import { AWAY_COLOR, HOME_COLOR, Pitch } from "./pitch";

type Obs = { id: string; kind: "fact" | "observation"; category: string; t: number; clock: string; team: string; title: string; detail: string; severity: number; evidence?: any };
type Version = { entry_id: string; version: number; run_id: string; t: number; clock: string; kind: string; status: string; team: string; title: string; statement: string; confidence: string; payload: any; trace_id: string };
type Entry = Version & { history: Version[] };
type TraceItem =
  | { kind: "thinking"; text: string }
  | { kind: "tool"; id: string; name: string; input: any; result_id?: string; is_error?: boolean; content?: any; ms?: number }
  | { kind: "ledger"; entry: Version };
type Run = { run_id?: string; trigger: string; trigger_type: string; clock?: string; items: TraceItem[]; briefing: string; done?: any; error?: string; started: number };
type Selected =
  | { kind: "result"; run_id: string; ref: string; tool: string; input: any; result: any; claim?: string; ms?: number }
  | { kind: "observation"; obs: Obs; claim?: string }
  | null;

const JUMPS: [string, number][] = [["Kick-off", 0], ["20:00", 1200], ["40:00", 2400], ["2H 47:57", 3000], ["57:57", 3600], ["67:57", 4200], ["72:57", 4500], ["82:57", 5100], ["87:57", 5400]];
const STATUS_STYLE: Record<string, string> = {
  active: "bg-sky-500/15 text-sky-300 border-sky-500/40",
  reinforced: "bg-emerald-500/15 text-emerald-300 border-emerald-500/40",
  revised: "bg-amber-500/15 text-amber-300 border-amber-500/40",
  withdrawn: "bg-zinc-500/15 text-zinc-400 border-zinc-500/40 line-through",
  inconclusive: "bg-slate-500/15 text-slate-300 border-slate-500/40",
};
const pct = (v: number | null | undefined) => (v == null ? "–" : `${Math.round(v * 100)}%`);

function Badge({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <span className={`inline-flex items-center rounded border px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide ${className}`}>{children}</span>;
}
function Panel({ title, right, children, className = "" }: { title: string; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={`flex min-h-0 flex-col rounded-lg border border-slate-800 bg-slate-900/60 ${className}`}>
      <header className="flex items-center justify-between border-b border-slate-800 px-3 py-1.5">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-400">{title}</h2>
        {right}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div>
    </section>
  );
}

export default function CommandCentre() {
  const [session, setSession] = useState("");
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(60);
  const [auto, setAuto] = useState(true);
  const [fast, setFast] = useState(true);
  const [state, setState] = useState<any>(null);
  const [ledger, setLedger] = useState<Entry[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [running, setRunning] = useState(false);
  const [question, setQuestion] = useState("");
  const [selected, setSelected] = useState<Selected>(null);
  const [telemetry, setTelemetry] = useState<any>(null);
  const [inspector, setInspector] = useState<any>(null);
  const [showInspector, setShowInspector] = useState(false);
  const lastInvestigated = useRef(-1);
  const resumeAfterRun = useRef(false);
  const fetching = useRef(false);
  const pendingT = useRef<number | null>(null);

  useEffect(() => {
    let s = new URLSearchParams(window.location.search).get("session") ?? localStorage.getItem("touchline-session");
    if (!s) { s = `s-${crypto.randomUUID().slice(0, 8)}`; localStorage.setItem("touchline-session", s); }
    setSession(s);
    fetch("/api/telemetry").then((r) => r.json()).then(setTelemetry).catch(() => setTelemetry({ state: "degraded", reason: "status unavailable" }));
  }, []);

  const loadState = useCallback(async (at: number) => {
    if (fetching.current) { pendingT.current = at; return; }
    fetching.current = true;
    try {
      const r = await fetch(`/api/state?t=${at}`);
      setState(await r.json());
    } finally {
      fetching.current = false;
      if (pendingT.current != null) { const p = pendingT.current; pendingT.current = null; loadState(p); }
    }
  }, []);
  const loadLedger = useCallback(async (at: number) => {
    if (!session) return;
    const r = await fetch(`/api/ledger?session=${session}&t=${at}`);
    setLedger((await r.json()).entries ?? []);
  }, [session]);

  useEffect(() => { loadState(t); }, [t, loadState]);
  useEffect(() => { if (!playing) loadLedger(t); }, [playing, t, loadLedger]);

  // Replay clock.
  useEffect(() => {
    if (!playing || running) return;
    const id = setInterval(() => {
      setT((cur) => {
        const end = state?.match?.end_t ?? 5764;
        const next = Math.min(end, cur + speed * 0.25);
        if (next >= end) setPlaying(false);
        return next;
      });
    }, 250);
    return () => clearInterval(id);
  }, [playing, running, speed, state?.match?.end_t]);

  const investigate = useCallback(async (opts: { trigger_type: "autonomous" | "manual" | "reassessment"; question?: string }) => {
    if (running || !session) return;
    setRunning(true);
    const since = lastInvestigated.current;
    const at = t;
    if (opts.trigger_type !== "manual") lastInvestigated.current = at;
    const run: Run = { trigger: opts.question ?? opts.trigger_type, trigger_type: opts.trigger_type, items: [], briefing: "", started: Date.now() };
    setRuns((rs) => [...rs, run]);
    const update = (fn: (r: Run) => void) => setRuns((rs) => { const copy = [...rs]; const last = { ...copy[copy.length - 1], items: [...copy[copy.length - 1].items] }; fn(last); copy[copy.length - 1] = last; return copy; });
    try {
      const res = await fetch("/api/investigate", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ t: at, session_id: session, since_t: since, question: opts.question, trigger_type: opts.trigger_type, effort: fast ? "low" : "medium", budget: fast ? 6 : undefined }),
      });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const part of parts) {
          if (!part.startsWith("data: ")) continue;
          const e = JSON.parse(part.slice(6));
          update((r) => {
            if (e.type === "run") { r.run_id = e.run_id; r.clock = e.clock; r.trigger = e.trigger; }
            else if (e.type === "thinking") {
              const lastItem = r.items[r.items.length - 1];
              if (lastItem?.kind === "thinking") r.items[r.items.length - 1] = { kind: "thinking", text: lastItem.text + e.text };
              else r.items.push({ kind: "thinking", text: e.text });
            } else if (e.type === "text") r.briefing += e.text;
            else if (e.type === "tool_call") r.items.push({ kind: "tool", id: e.id, name: e.name, input: e.input });
            else if (e.type === "tool_result") {
              const i = r.items.findIndex((x) => x.kind === "tool" && x.id === e.id);
              if (i >= 0) r.items[i] = { ...(r.items[i] as any), result_id: e.result_id, is_error: e.is_error, content: e.content, ms: e.ms };
            } else if (e.type === "ledger") r.items.push({ kind: "ledger", entry: e.entry });
            else if (e.type === "done") { r.done = e; if (!r.briefing) r.briefing = e.final_text; }
            else if (e.type === "error") r.error = e.message;
          });
          if (e.type === "ledger") loadLedger(at);
        }
      }
    } catch (err) {
      update((r) => { r.error = err instanceof Error ? err.message : String(err); });
    } finally {
      setRunning(false);
      loadLedger(at);
      if (resumeAfterRun.current) { resumeAfterRun.current = false; setPlaying(true); }
    }
  }, [running, session, t, loadLedger, fast]);

  // Autonomous operation: new material items at a checkpoint → pause, investigate, resume.
  useEffect(() => {
    if (!auto || running || !state?.observations) return;
    const fresh = (state.observations as Obs[]).filter((o) => o.t > lastInvestigated.current && (o.kind === "observation" || o.category === "goal"));
    if (!fresh.length || !playing) return;
    resumeAfterRun.current = true;
    setPlaying(false);
    investigate({ trigger_type: "autonomous" });
  }, [state, auto, running, playing, investigate]);

  // Inspector refresh.
  useEffect(() => {
    if (!showInspector || !session) return;
    const load = () => fetch(`/api/inspector?session=${session}&t=${t}`).then((r) => r.json()).then(setInspector).catch(() => {});
    load();
    const id = setInterval(load, 4000);
    return () => clearInterval(id);
  }, [showInspector, session, t]);

  const traceLink = (traceId?: string) => (traceId && telemetry?.trace_url_template ? telemetry.trace_url_template.replace("{trace_id}", traceId) : undefined);

  const openEvidence = async (ref: string, runId: string, claim?: string) => {
    const obs = (state?.observations as Obs[] | undefined)?.find((o) => o.id === ref);
    if (obs) return setSelected({ kind: "observation", obs, claim });
    for (const r of runs) {
      if (r.run_id !== runId) continue;
      const it = r.items.find((x) => x.kind === "tool" && x.result_id === ref) as any;
      if (it) return setSelected({ kind: "result", run_id: runId, ref, tool: it.name, input: it.input, result: it.content, claim, ms: it.ms });
    }
    const res = await fetch(`/api/evidence?run=${runId}&ref=${ref}`);
    if (res.ok) { const d = await res.json(); setSelected({ kind: "result", run_id: runId, ref, tool: d.tool, input: d.input, result: d.result, claim, ms: d.duration_ms }); }
  };

  // Rewind-safe: moving back in time also moves the autonomous cursor back, and the ledger reloads as it was at that time.
  const seek = (v: number) => {
    if (v < lastInvestigated.current) lastInvestigated.current = v;
    setSelected(null);
    setT(v);
  };

  const selectObservation = async (o: Obs) => {
    if (o.kind === "fact" && o.category === "goal") {
      const r = await fetch(`/api/freeze?event=${o.id.replace(/^fact-/, "")}&t=${t}`);
      if (r.ok) {
        const d = await r.json();
        return setSelected({ kind: "result", run_id: "data-feed", ref: "360", tool: "freeze_frame", input: { event_id: o.id }, result: d.result });
      }
    }
    setSelected({ kind: "observation", obs: o });
  };

  const newSession = () => {
    const s = `s-${crypto.randomUUID().slice(0, 8)}`;
    localStorage.setItem("touchline-session", s);
    setSession(s); setLedger([]); setRuns([]); setSelected(null); lastInvestigated.current = -1;
  };

  const m = state?.match;
  const home = m?.home_team ?? "Home";
  const away = m?.away_team ?? "Away";
  const current = runs[runs.length - 1];
  const last10 = state?.metrics?.last_10?.teams;
  const observations: Obs[] = state?.observations ?? [];
  const recentEvents = (state?.events ?? []).filter((e: any) => e.t > (state?.clock?.t ?? 0) - 90);
  const pitchEvidence = selected?.kind === "result" && ["zone_map", "freeze_frame", "pass_network", "list_events"].includes(selected.tool) ? { tool: selected.tool, result: selected.result } : null;

  return (
    <div className="flex h-screen flex-col gap-2 bg-[#07090c] p-2 font-sans text-slate-200">
      {/* Header */}
      <header className="flex items-center gap-4 rounded-lg border border-slate-800 bg-slate-900/70 px-4 py-2">
        <div>
          <div className="text-lg font-black tracking-[0.25em] text-lime-300">TOUCHLINE</div>
          <div className="text-[10px] text-slate-500">Every decision deserves a second look.</div>
        </div>
        <div className="flex items-center gap-3 text-2xl font-bold tabular-nums">
          <span style={{ color: HOME_COLOR }}>{home}</span>
          <span>{state?.score?.[home] ?? 0} – {state?.score?.[away] ?? 0}</span>
          <span style={{ color: AWAY_COLOR }}>{away}</span>
          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-base text-lime-300">{state?.clock?.label ?? "–"}</span>
        </div>
        <div className="flex-1 text-[11px] leading-tight text-slate-400">
          {m ? `${m.competition} ${m.stage} · ${m.stadium}` : ""}
          <div><Badge className="border-amber-500/40 text-amber-300">Historical replay</Badge> <span className="text-slate-500">StatsBomb open data · not live</span></div>
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <span title={telemetry?.reason} className={`rounded border px-2 py-1 ${telemetry?.state === "ok" ? "border-emerald-600 text-emerald-300" : "border-amber-600 text-amber-300"}`}>
            Langfuse: {telemetry?.state === "ok" ? "tracing" : telemetry?.state === "disabled" ? "off (degraded)" : telemetry?.state ?? "…"}
          </span>
          {telemetry?.session_url_template && session && <a href={telemetry.session_url_template.replace("{session_id}", session)} target="_blank" rel="noreferrer" className="rounded border border-sky-700 px-2 py-1 text-sky-300 hover:bg-sky-500/10">Langfuse session ↗</a>}
          <button onClick={() => setShowInspector((v) => !v)} className="rounded border border-yellow-600/60 px-2 py-1 text-yellow-300 hover:bg-yellow-500/10">ClickHouse Inspector</button>
          <button onClick={newSession} className="rounded border border-slate-700 px-2 py-1 text-slate-400 hover:bg-slate-800">New session</button>
        </div>
      </header>

      {/* Replay controls */}
      <div className="flex items-center gap-3 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-1.5 text-xs">
        <button onClick={() => setPlaying((p) => !p)} disabled={running} className="w-20 rounded bg-lime-400 px-3 py-1 font-semibold text-black disabled:opacity-40">{playing ? "Pause" : "Play"}</button>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className="rounded bg-slate-800 px-1 py-1">
          {[30, 60, 120, 240].map((s) => <option key={s} value={s}>×{s}</option>)}
        </select>
        <input type="range" min={0} max={m?.end_t ?? 5764} step={1} value={t} disabled={running} onChange={(e) => { setPlaying(false); seek(Number(e.target.value)); }} className="flex-1 accent-lime-400" />
        <div className="flex flex-wrap gap-1">
          {JUMPS.map(([l, v]) => <button key={l} disabled={running} onClick={() => { setPlaying(false); seek(v); }} className="rounded border border-slate-700 px-1.5 py-0.5 text-slate-300 hover:bg-slate-800 disabled:opacity-40">{l}</button>)}
        </div>
        <label title="Lower reasoning effort: faster, less thorough" className="flex items-center gap-1 text-slate-300"><input type="checkbox" checked={fast} onChange={(e) => setFast(e.target.checked)} className="accent-lime-400" />Fast</label>
        <label className="flex items-center gap-1 text-slate-300"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="accent-lime-400" />Autonomous</label>
        <button disabled={running} onClick={() => investigate({ trigger_type: "autonomous" })} className="rounded border border-lime-500/60 px-2 py-1 text-lime-300 disabled:opacity-40">Investigate now</button>
        <button disabled={running || !ledger.some((l) => l.status !== "withdrawn")} onClick={() => investigate({ trigger_type: "reassessment" })} className="rounded border border-amber-500/60 px-2 py-1 text-amber-300 disabled:opacity-40">Reassess ledger</button>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-[300px_minmax(0,1fr)_380px] gap-2">
        {/* Left: data feed */}
        <div className="flex min-h-0 flex-col gap-2">
          <Panel title="Observe · data feed" right={<span className="text-[10px] text-slate-500">deterministic</span>} className="flex-[3]">
            {!observations.length && <div className="text-xs text-slate-500">No detected changes yet. Facts and statistical shifts appear here as the replay advances.</div>}
            <ul className="space-y-1.5">
              {[...observations].reverse().map((o) => (
                <li key={o.id}>
                  <button onClick={() => selectObservation(o)} className="w-full rounded border border-slate-800 bg-slate-950/50 p-1.5 text-left hover:border-slate-600">
                    <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
                      <Badge className={o.kind === "fact" ? "border-emerald-600/50 text-emerald-300" : "border-yellow-600/50 text-yellow-300"}>{o.kind}</Badge>
                      <span className="font-mono">{o.clock}</span>
                      {o.t > lastInvestigated.current && <span className="text-lime-400">new</span>}
                    </div>
                    <div className="mt-0.5 text-xs leading-snug" style={{ color: o.team === home ? "#fecaca" : "#bfdbfe" }}>{o.title}</div>
                    {o.kind === "fact" && <div className="text-[11px] text-slate-400">{o.detail}</div>}
                  </button>
                </li>
              ))}
            </ul>
          </Panel>
          <Panel title="Event stream" className="flex-[2]">
            <ul className="space-y-0.5 font-mono text-[10.5px]">
              {(state?.events ?? []).slice(0, 40).map((e: any) => (
                <li key={e.event_id} className="truncate text-slate-400">
                  <span className="text-slate-600">{e.clock.slice(3)}</span>{" "}
                  <span style={{ color: e.team === home ? HOME_COLOR : AWAY_COLOR }}>■</span> {e.type}{e.outcome && e.outcome !== "Complete" ? ` (${e.outcome})` : ""} · {e.player}
                </li>
              ))}
            </ul>
          </Panel>
        </div>

        {/* Centre: pitch, metrics, investigation */}
        <div className="flex min-h-0 flex-col gap-2">
          <div className="grid grid-cols-[minmax(0,1fr)_230px] gap-2">
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2">
              <div className="mb-1 flex items-center justify-between text-[11px]">
                <span className="font-semibold uppercase tracking-[0.14em] text-slate-400">Evidence pitch</span>
                {pitchEvidence ? <button onClick={() => setSelected(null)} className="text-slate-400 hover:text-white">show live events ✕</button> : <span className="text-slate-500">live events</span>}
              </div>
              <Pitch home={home} away={away} events={recentEvents} evidence={pitchEvidence} />
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2 text-[11px]">
              <div className="mb-1 font-semibold uppercase tracking-[0.14em] text-slate-400">Last 10 min</div>
              <div className="mb-2 text-[10px] text-slate-500">ClickHouse, clock-bounded</div>
              {last10 && ([["possession_share", "Possession", pct], ["field_tilt", "Field tilt", pct], ["pass_completion", "Pass completion", pct], ["xg", "xG", (v: number) => v?.toFixed(2)], ["pressures_opp_half", "Pressures opp. half", String], ["progressive_actions", "Progressive actions", String]] as [string, string, (v: any) => string][]).map(([k, label, f]) => {
                const a = last10[home]?.[k] ?? 0, b = last10[away]?.[k] ?? 0;
                const share = k === "possession_share" || k === "field_tilt" ? a : a + b ? a / (a + b) : 0.5;
                return (
                  <div key={k} className="mb-1.5">
                    <div className="flex justify-between"><span style={{ color: HOME_COLOR }}>{f(last10[home]?.[k])}</span><span className="text-slate-400">{label}</span><span style={{ color: AWAY_COLOR }}>{f(last10[away]?.[k])}</span></div>
                    <div className="flex h-1.5 overflow-hidden rounded bg-slate-800"><div style={{ width: `${share * 100}%`, background: HOME_COLOR }} /><div className="flex-1" style={{ background: AWAY_COLOR }} /></div>
                  </div>
                );
              })}
            </div>
          </div>

          <Momentum t={t} markers={[...ledger.flatMap((l) => l.history.map((h) => ({ t: h.t, label: h.status === "active" ? "new" : h.status.slice(0, 5) }))), ...runs.filter((r) => r.done && r.clock).map((r) => ({ t: r.done.t ?? 0, label: "" }))].filter((m, i, a) => m.t > 0 && a.findIndex((z) => z.t === m.t && z.label === m.label) === i)} />

          {selected && (
            <div className="max-h-56 overflow-y-auto rounded-lg border border-yellow-700/50 bg-slate-900/80 p-2 text-[11px]">
              <div className="mb-1 flex items-center justify-between">
                <div className="font-semibold text-yellow-300">
                  {selected.kind === "result" ? (selected.run_id === "data-feed" ? `StatsBomb 360 freeze frame from ClickHouse · ${selected.result.event.clock} · ${selected.result.event.player}` : `ClickHouse result ${selected.ref} · ${selected.tool} · ${selected.ms ?? "?"} ms · run ${selected.run_id.slice(0, 8)}`) : `Data feed ${selected.obs.kind}: ${selected.obs.id}`}
                </div>
                <button onClick={() => setSelected(null)} className="text-slate-400">✕</button>
              </div>
              {selected.claim && <div className="mb-1 rounded border border-violet-600/40 bg-violet-500/10 p-1.5"><Badge className="border-violet-500/50 text-violet-300">Claude&apos;s interpretation</Badge> {selected.claim}</div>}
              <div className="mb-1"><Badge className="border-yellow-600/50 text-yellow-300">Deterministic data</Badge> <span className="text-slate-400">{selected.kind === "result" ? "Computed by ClickHouse SQL for the agent, bounded by the replay clock." : selected.obs.detail}</span></div>
              {selected.kind === "result" && selected.tool === "compare_windows" ? (
                <table className="w-full font-mono text-[10.5px]">
                  <thead><tr className="text-slate-500"><th className="text-left">metric</th>{[home, away].map((tm) => <th key={tm} colSpan={3} className="text-right" style={{ color: tm === home ? HOME_COLOR : AWAY_COLOR }}>{tm}: A → B (Δ)</th>)}</tr></thead>
                  <tbody>
                    <tr className="text-slate-500"><td>window</td><td colSpan={6} className="text-right">A {selected.result.window_a.label} · B {selected.result.window_b.label}</td></tr>
                    {Object.keys(selected.result.window_a.teams[home]).map((k) => (
                      <tr key={k} className="border-t border-slate-800"><td className="text-slate-300">{k}</td>{[home, away].map((tm) => <td key={tm} colSpan={3} className="text-right">{String(selected.result.window_a.teams[tm][k])} → {String(selected.result.window_b.teams[tm][k])} <span className="text-slate-500">({String(selected.result.change_b_minus_a[tm][k])})</span></td>)}</tr>
                    ))}
                  </tbody>
                </table>
              ) : selected.kind === "observation" && selected.obs.evidence ? (
                <div className="font-mono text-[10.5px] text-slate-300">
                  {selected.obs.evidence.metric}: {String(selected.obs.evidence.before)} → {String(selected.obs.evidence.after)} (Δ {String(selected.obs.evidence.delta)}, threshold {String(selected.obs.evidence.threshold)}) · window {selected.obs.evidence.window_label} vs {selected.obs.evidence.prev_window_label} · sample {selected.obs.evidence.sample.before} → {selected.obs.evidence.sample.after} {selected.obs.evidence.sample.unit}
                  <div className="mt-1 text-slate-500">{selected.obs.evidence.definition}</div>
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-all font-mono text-[10px] text-slate-300">{JSON.stringify(selected.kind === "result" ? { input: selected.input, result: selected.result } : selected.obs, null, 1).slice(0, 6000)}</pre>
              )}
            </div>
          )}

          <Panel
            title={`Investigate · Claude ${current?.clock ? `· ${current.clock}` : ""}`}
            right={running ? <span className="animate-pulse text-[11px] text-lime-300">investigating… replay paused</span> : <span className="text-[10px] text-slate-500">{runs.length} investigation{runs.length === 1 ? "" : "s"}</span>}
            className="flex-1"
          >
            <form onSubmit={(e) => { e.preventDefault(); if (question.trim()) { investigate({ trigger_type: "manual", question }); setQuestion(""); } }} className="mb-2 flex gap-2">
              <input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Investigate this… e.g. “Why did England lose the midfield?”" className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs outline-none focus:border-lime-500" />
              <button disabled={running || !question.trim()} className="rounded bg-violet-500 px-3 py-1 text-xs font-semibold text-white disabled:opacity-40">Ask</button>
            </form>
            {!current && <div className="text-xs text-slate-500">Press Play. With Autonomous on, Touchline pauses at each material change and Claude investigates it. Every tool call below is real and its result is inspectable.</div>}
            {current && (
              <div className="space-y-1.5 text-xs">
                <div className="text-[11px] text-slate-400"><Badge className="border-slate-600 text-slate-300">{current.trigger_type}</Badge> {current.trigger}</div>
                {current.items.map((it, i) => it.kind === "thinking" ? (
                  <div key={i} className="border-l-2 border-slate-700 pl-2 text-[11px] italic text-slate-400"><span className="not-italic text-[9px] uppercase tracking-wider text-slate-600">reasoning summary · </span>{it.text.slice(0, 600)}{it.text.length > 600 ? "…" : ""}</div>
                ) : it.kind === "tool" ? (
                  <div key={i} className={`flex items-start gap-2 rounded border px-2 py-1 font-mono text-[10.5px] ${it.is_error ? "border-red-700/60 bg-red-950/30" : "border-slate-800 bg-slate-950/60"}`}>
                    <span className={it.content === undefined ? "animate-pulse text-lime-300" : it.is_error ? "text-red-400" : "text-emerald-400"}>{it.content === undefined ? "●" : it.is_error ? "✕" : "✓"}</span>
                    <div className="min-w-0 flex-1">
                      <span className="text-sky-300">{it.name}</span> <span className="text-slate-500">{JSON.stringify(it.input).slice(0, 140)}</span>
                      {it.is_error && <div className="text-red-300">{String(it.content?.error ?? "").slice(0, 220)}</div>}
                    </div>
                    {it.result_id && <button onClick={() => openEvidence(it.result_id!, current.run_id!)} className="shrink-0 rounded border border-yellow-600/50 px-1 text-yellow-300">{it.result_id}</button>}
                    {it.ms != null && <span className="shrink-0 text-slate-500">{it.ms}ms</span>}
                  </div>
                ) : (
                  <div key={i} className="rounded border border-violet-700/50 bg-violet-950/30 px-2 py-1 text-[11px]">
                    <Badge className="border-violet-500/50 text-violet-300">ledger</Badge> {it.entry.entry_id} v{it.entry.version} · <span className="uppercase">{it.entry.kind}</span> · {it.entry.status} · {it.entry.title}
                  </div>
                ))}
                {current.briefing && <div className="rounded border border-lime-700/40 bg-lime-950/20 p-2 text-[12px] leading-relaxed text-slate-100"><Badge className="border-lime-500/50 text-lime-300">Briefing · Claude</Badge> {current.briefing}</div>}
                {current.error && <div className="rounded border border-red-700 bg-red-950/40 p-2 text-red-300">Error: {current.error}</div>}
                {current.done && <Observability done={current.done} link={current.done.observability?.trace_url ?? traceLink(current.done.observability?.trace_id)} />}
              </div>
            )}
          </Panel>
        </div>

        {/* Right: ledger */}
        <Panel title="Decision ledger" right={<span className="text-[10px] text-slate-500">append-only · ClickHouse</span>}>
          {!ledger.length && <div className="text-xs text-slate-500">No hypotheses or recommendations yet. Claude writes here; every entry cites ClickHouse results and is reassessed as the match moves on.</div>}
          <div className="space-y-2">
            {[...ledger].reverse().map((l) => (
              <article key={l.entry_id} className={`rounded border p-2 text-xs ${l.status === "withdrawn" ? "border-slate-800 opacity-60" : "border-slate-700 bg-slate-950/50"}`}>
                <div className="flex flex-wrap items-center gap-1">
                  <Badge className={l.kind === "recommendation" ? "border-lime-500/50 text-lime-300" : "border-violet-500/50 text-violet-300"}>{l.kind}</Badge>
                  <Badge className={STATUS_STYLE[l.status] ?? ""}>{l.status}</Badge>
                  <span className="text-[10px] text-slate-500">{l.confidence} confidence · {l.team} · {l.entry_id}</span>
                </div>
                <div className={`mt-1 font-semibold leading-snug ${l.status === "withdrawn" ? "line-through" : ""}`}>{l.title}</div>
                <div className="mt-0.5 text-[11.5px] leading-snug text-slate-300">{l.statement}</div>
                {l.payload.trade_offs?.length > 0 && <div className="mt-1 text-[11px] text-amber-200/80">Trade-offs: {l.payload.trade_offs.join(" · ")}</div>}
                {l.history[0].payload.monitoring_criteria?.length > 0 && <div className="mt-1 text-[11px] text-sky-200/80">Monitoring criteria (set {l.history[0].clock}): {l.history[0].payload.monitoring_criteria.join(" · ")}</div>}
                {l.payload.alternatives?.length > 0 && <div className="mt-1 text-[11px] text-slate-400">Tested alternatives: {l.payload.alternatives.map((a: any) => `${a.hypothesis} (${a.status})`).join(" · ")}</div>}
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {l.payload.evidence.map((ev: any, i: number) => (
                    <button key={i} title={ev.claim} onClick={() => openEvidence(ev.ref, l.run_id, ev.claim)} className="max-w-full truncate rounded border border-yellow-700/50 px-1 text-left text-[10px] text-yellow-200 hover:bg-yellow-500/10">
                      {ev.ref}: {ev.claim.slice(0, 60)}{ev.claim.length > 60 ? "…" : ""}
                    </button>
                  ))}
                </div>
                <ol className="mt-1.5 space-y-0.5 border-t border-slate-800 pt-1 text-[10.5px] text-slate-400">
                  {l.history.map((h) => (
                    <li key={h.version}>
                      v{h.version} <span className={`rounded px-1 ${STATUS_STYLE[h.status] ?? ""}`}>{h.status}</span> at {h.clock}
                      {h.payload.reason && <span className="text-slate-300"> · {h.payload.reason}</span>}
                      {traceLink(h.trace_id) ? <a href={traceLink(h.trace_id)} target="_blank" rel="noreferrer" className="ml-1 text-sky-400 underline">{h.version === 1 ? "original trace" : "reassessment trace"} ↗</a> : <span className="ml-1 text-slate-600">{h.trace_id ? `trace ${h.trace_id.slice(0, 8)}` : "no trace"}</span>}
                    </li>
                  ))}
                </ol>
              </article>
            ))}
          </div>
        </Panel>
      </div>

      {showInspector && (
        <aside className="fixed right-2 top-2 bottom-2 z-20 w-[520px] overflow-y-auto rounded-lg border border-yellow-700/60 bg-[#0b0d10]/95 p-3 text-xs shadow-2xl">
          <div className="mb-2 flex items-center justify-between">
            <div className="font-bold tracking-wider text-yellow-300">ClickHouse Intelligence Inspector</div>
            <button onClick={() => setShowInspector(false)} className="text-slate-400">✕</button>
          </div>
          {!inspector ? <div className="text-slate-500">Loading…</div> : (
            <div className="space-y-3">
              <div className="text-slate-400">Replay snapshot: <span className="font-mono text-lime-300">{inspector.snapshot.clock}</span> · {inspector.snapshot.match} · inspector queries {inspector.inspector_query_ms} ms</div>
              <div className="grid grid-cols-3 gap-2">
                {([["Match events", inspector.counts.match_events], ["Visible at clock", inspector.counts.events_visible_now], ["360 freeze frames", inspector.counts.freeze_frames], ["Player observations", inspector.counts.player_observations], ["Event types", inspector.counts.event_types], ["Agent steps (session)", inspector.counts.agent_steps], ["Ledger entries", inspector.ledger.entries], ["Ledger revisions", inspector.ledger.revisions], ["Agent runs (session)", inspector.counts.agent_runs]] as [string, number][]).map(([k, v]) => (
                  <div key={k} className="rounded border border-slate-800 bg-slate-900 p-2"><div className="text-lg font-bold tabular-nums text-yellow-200">{v?.toLocaleString()}</div><div className="text-[10px] text-slate-500">{k}</div></div>
                ))}
              </div>
              <div>
                <div className="mb-1 font-semibold text-slate-300">Recent analytical queries (system.query_log, measured)</div>
                <table className="w-full font-mono text-[10px]">
                  <thead><tr className="text-slate-500"><th className="text-left">time</th><th className="text-right">ms</th><th className="text-right">rows read</th><th className="pl-2 text-left">query</th></tr></thead>
                  <tbody>{inspector.recent_queries.map((q: any, i: number) => <tr key={i} className="border-t border-slate-800 align-top"><td>{q.at}</td><td className="text-right text-lime-300">{q.ms}</td><td className="text-right">{q.read_rows}</td><td className="truncate pl-2 text-slate-400" title={q.sql}>{q.sql.slice(0, 70)}</td></tr>)}</tbody>
                </table>
              </div>
              <div>
                <div className="mb-1 font-semibold text-slate-300">Investigations this session (agent_runs)</div>
                <table className="w-full font-mono text-[10px]">
                  <thead><tr className="text-slate-500"><th className="text-left">clock</th><th>trigger</th><th className="text-right">s</th><th className="text-right">tools</th><th className="text-right">rejects</th><th className="text-right">audit</th><th className="text-right">trace</th></tr></thead>
                  <tbody>{inspector.runs.map((r: any) => <tr key={r.run_id} className="border-t border-slate-800"><td>{r.t_label}</td><td className="text-center">{r.trigger_type}</td><td className="text-right">{(Number(r.duration_ms) / 1000).toFixed(0)}</td><td className="text-right">{r.tool_calls}</td><td className="text-right">{r.validation_rejections}</td><td className="text-right">{r.audit_traced}/{r.audit_checked}</td><td className="text-right">{traceLink(r.trace_id) ? <a className="text-sky-400 underline" href={traceLink(r.trace_id)} target="_blank" rel="noreferrer">open</a> : r.langfuse_status || "–"}</td></tr>)}</tbody>
                </table>
              </div>
              <div>
                <div className="mb-1 font-semibold text-slate-300">Materialised view</div>
                {inspector.materialized_view ? (
                  <div className="rounded border border-slate-800 bg-slate-900 p-2 font-mono text-[10px] text-slate-300">
                    {inspector.materialized_view.view} → team_buckets_5m · status <span className="text-lime-300">{inspector.materialized_view.status}</span> · last refresh {inspector.materialized_view.last_success_time} · next {inspector.materialized_view.next_refresh_time} · {inspector.materialized_view.target_rows} rows
                    <div className="mt-1 text-slate-500">REFRESH EVERY 1 MINUTE · SELECT match_id, team, intDiv(toUInt32(t), 300) AS bucket, countIf(...), sumIf(shot_xg, ...) FROM events WHERE team != &apos;&apos; GROUP BY match_id, team, bucket</div>
                  </div>
                ) : <div className="text-slate-500">unavailable</div>}
                <table className="mt-1 w-full font-mono text-[10px]">
                  <tbody>{(inspector.mv_queries ?? []).map((q: any, i: number) => <tr key={i} className="border-t border-slate-800 align-top"><td>{q.at}</td><td className="text-right text-lime-300">{q.ms}ms</td><td className="text-right">{q.read_rows}r</td><td className="truncate pl-2 text-slate-400" title={q.sql}>{q.sql.slice(0, 80)}</td></tr>)}</tbody>
                </table>
              </div>
              <JsonExplorer t={t} />
              <div>
                <div className="mb-1 font-semibold text-slate-300">Temporal and spatial capabilities in use</div>
                <ul className="list-disc space-y-0.5 pl-4 text-slate-400">{inspector.capabilities.map((c: string) => <li key={c}>{c}</li>)}</ul>
              </div>
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

function JsonExplorer({ t }: { t: number }) {
  const [d, setD] = useState<any>(null);
  useEffect(() => { fetch(`/api/json-explorer?t=${t}`).then((r) => r.json()).then(setD).catch(() => {}); }, [t]);
  if (!d) return null;
  return (
    <div>
      <div className="mb-1 font-semibold text-slate-300">Event detail explorer · native JSON ({d.source})</div>
      {(["pass_body_part", "shots_detail"] as const).map((k) => (
        <div key={k} className="mb-2 rounded border border-slate-800 bg-slate-900 p-2">
          <pre className="mb-1 whitespace-pre-wrap font-mono text-[9.5px] text-sky-200/80">{d[k].sql}</pre>
          {d[k].error ? <div className="text-red-300">{d[k].error}</div> : (
            <>
              <div className="text-[10px] text-slate-500">{d[k].rows.length} rows · {d[k].ms} ms · {d[k].read_rows} rows read · t ≤ cursor</div>
              <table className="w-full font-mono text-[10px]"><tbody>{d[k].rows.slice(0, 8).map((r: any, i: number) => <tr key={i} className="border-t border-slate-800">{Object.values(r).map((v: any, j: number) => <td key={j} className="pr-2">{String(v)}</td>)}</tr>)}</tbody></table>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

const JUDGES = ["evidence_faithfulness", "causal_discipline", "reassessment_quality"];

function AgentQuality({ done }: { done: any }) {
  const [judge, setJudge] = useState<any>(null);
  const traceId = done.observability?.trace_id;
  useEffect(() => {
    if (!traceId) return;
    let alive = true;
    const load = () => fetch(`/api/quality?trace=${traceId}`).then((r) => r.json()).then((d) => alive && setJudge(d)).catch(() => {});
    load();
    const id = setInterval(load, 15000);
    return () => { alive = false; clearInterval(id); };
  }, [traceId]);
  const q = done.quality ?? {};
  const fmt = (v: number | null, name: string) => (v == null ? "unavailable" : name === "validation_rejections" ? String(v) : `${Math.round(v * 100)}%`);
  return (
    <div className="mt-1.5 border-t border-slate-800 pt-1.5">
      <div className="mb-1 font-semibold uppercase tracking-[0.12em] text-slate-400">Agent quality</div>
      <div className="grid grid-cols-5 gap-1 font-mono text-[10px]">
        {Object.entries(q).map(([name, v]: [string, any]) => (
          <div key={name} title={v.detail} className={`rounded border px-1 py-0.5 ${v.value == null ? "border-slate-700 text-slate-500" : (name === "validation_rejections" ? v.value === 0 : v.value === 1) ? "border-emerald-700 text-emerald-300" : "border-amber-700 text-amber-300"}`}>
            <div className="truncate">{name}</div><div className="text-[11px]">{fmt(v.value, name)}</div>
          </div>
        ))}
      </div>
      <div className="mt-1 flex flex-wrap gap-1 font-mono text-[10px]">
        {JUDGES.map((name) => {
          const s = judge?.scores?.find((x: any) => x.name === name);
          return <span key={name} title={s?.comment ?? "Langfuse LLM-as-a-judge evaluator, runs asynchronously after the trace completes"} className={`rounded border px-1 py-0.5 ${s ? (Number(s.value) >= 0.8 ? "border-emerald-700 text-emerald-300" : "border-amber-700 text-amber-300") : "border-slate-700 text-slate-500"}`}>{name}: {s ? Number(s.value).toFixed(2) : judge?.available === false ? "unavailable" : "pending (Langfuse judge)"}</span>;
        })}
      </div>
      <div className="mt-1 text-[10px] text-slate-500">Deterministic scores are computed by Touchline and sent to Langfuse; judge scores come from Langfuse evaluators. Alerts are configured in Langfuse.</div>
    </div>
  );
}

function Observability({ done, link }: { done: any; link?: string }) {
  const o = done.observability ?? {};
  const u = done.usage ?? {};
  return (
    <div className="rounded border border-slate-700 bg-slate-950/70 p-2 text-[11px] text-slate-300">
      <div className="mb-1 font-semibold uppercase tracking-[0.12em] text-slate-400">Accountability</div>
      <div className="grid grid-cols-4 gap-x-3 gap-y-0.5 font-mono text-[10.5px]">
        <span>duration {(done.ms / 1000).toFixed(1)} s</span>
        <span>model calls {u.turns}</span>
        <span>tool calls {u.tool_calls}{u.tool_errors ? ` (${u.tool_errors} errors)` : ""}</span>
        <span>ClickHouse {u.clickhouse_queries} queries · {u.clickhouse_ms} ms</span>
        <span>tokens in {u.input_tokens} · out {u.output_tokens}</span>
        <span>cache read {u.cache_read_tokens} · write {u.cache_write_tokens}</span>
        <span className={done.validation?.rejections ? "text-amber-300" : ""}>guard rejections {done.validation?.rejections ?? 0}/{done.validation?.checks ?? 0}</span>
        <span className={done.audit?.unverified?.length ? "text-amber-300" : "text-emerald-300"}>briefing numbers traced {done.audit?.traced}/{done.audit?.checked}</span>
      </div>
      {done.audit?.unverified?.length > 0 && <div className="mt-1 text-amber-300">Not traced to a tool result: {done.audit.unverified.join(", ")}</div>}
      <div className="mt-1 text-[10px] text-slate-500">Numerical checks are limited: they confirm each number appears in a cited ClickHouse result, not that the claim is right.</div>
      <div className="mt-1.5 flex items-center gap-2">
        <span className={o.langfuse === "exported" ? "text-emerald-300" : "text-amber-300"}>Langfuse: {o.langfuse}{o.reason ? ` (${o.reason})` : ""}</span>
        {link && <a href={link} target="_blank" rel="noreferrer" className="rounded border border-sky-600 px-2 py-0.5 text-sky-300 hover:bg-sky-500/10">Inspect investigation trace ↗</a>}
      </div>
      {done.quality && <AgentQuality done={done} />}
    </div>
  );
}

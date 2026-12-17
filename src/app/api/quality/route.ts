import { telemetry } from "@/lib/telemetry";

/** Scores Langfuse holds for a trace (deterministic ones from Touchline, LLM-as-a-judge ones from Langfuse evaluators). Keys stay server-side. */
export async function GET(request: Request) {
  const traceId = new URL(request.url).searchParams.get("trace") ?? "";
  const t = telemetry();
  if (!t.enabled || !/^[0-9a-f]{32}$/.test(traceId)) return Response.json({ available: false, reason: t.enabled ? "no trace" : t.reason, scores: [] });
  try {
    const auth = Buffer.from(`${process.env.LANGFUSE_PUBLIC_KEY}:${process.env.LANGFUSE_SECRET_KEY}`).toString("base64");
    const res = await fetch(`${t.baseUrl}/api/public/v3/scores?traceId=${traceId}&limit=100`, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(6000) });
    if (!res.ok) return Response.json({ available: false, reason: `Langfuse ${res.status}`, scores: [] });
    const d = await res.json();
    const scores = (d.data ?? []).map((s: Record<string, unknown>) => ({ name: s.name, value: s.value, string_value: s.stringValue, source: s.source, comment: s.comment }));
    return Response.json({ available: true, scores });
  } catch (err) {
    return Response.json({ available: false, reason: err instanceof Error ? err.message : String(err), scores: [] });
  }
}

import { runInvestigation, type AgentEvent, type TriggerType } from "@/lib/agent";
import { DEFAULT_MATCH_ID } from "@/lib/match";

export const maxDuration = 300;

/** POST { t, session_id, since_t?, question?, match? } → server-sent events of one investigation. */
export async function POST(request: Request) {
  const body = await request.json();
  const opts = {
    matchId: Number(body.match ?? DEFAULT_MATCH_ID),
    clock: Number(body.t ?? 0),
    sessionId: String(body.session_id ?? "default"),
    sinceT: Number(body.since_t ?? -1),
    question: typeof body.question === "string" && body.question.trim() ? body.question.trim().slice(0, 500) : undefined,
    triggerType: (["autonomous", "manual", "reassessment"].includes(body.trigger_type) ? body.trigger_type : "autonomous") as TriggerType,
    effort: body.effort === "low" ? ("low" as const) : undefined,
    budget: Number.isInteger(body.budget) && body.budget > 0 ? Math.min(body.budget, 12) : undefined,
  };
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (e: AgentEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
      try {
        await runInvestigation(opts, send);
      } catch (err) {
        send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}

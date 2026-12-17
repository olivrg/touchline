/**
 * Langfuse accountability layer (OpenTelemetry). Optional at runtime: with no keys, or if Langfuse is unreachable,
 * investigations still run and the UI shows a degraded observability state. Keys never leave the server.
 */
import { NodeSDK } from "@opentelemetry/sdk-node";
import { isLangfuseSpan, LangfuseSpanProcessor } from "@langfuse/otel";
import { LangfuseClient } from "@langfuse/client";

type State = {
  enabled: boolean;
  reason: string;
  baseUrl?: string;
  projectId?: string;
  processor?: LangfuseSpanProcessor;
  client?: LangfuseClient;
  lastError?: string;
};

const g = globalThis as unknown as { __touchlineTelemetry?: State };

const redact = (s: string) =>
  s.replace(/sk-ant-[\w-]+/g, "[redacted]").replace(/sk-lf-[\w-]+/g, "[redacted]").replace(/pk-lf-[\w-]+/g, "[redacted]");

export function startTelemetry(): State {
  if (g.__touchlineTelemetry) return g.__touchlineTelemetry;
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  const baseUrl = (process.env.LANGFUSE_BASE_URL ?? "https://cloud.langfuse.com").replace(/\/$/, "");
  if (!publicKey || !secretKey) {
    g.__touchlineTelemetry = { enabled: false, reason: "Langfuse keys not configured" };
    return g.__touchlineTelemetry;
  }
  try {
    const processor = new LangfuseSpanProcessor({
      publicKey, secretKey, baseUrl,
      mask: ({ data }) => redact(typeof data === "string" ? data : JSON.stringify(data)),
      // Export only Touchline's own Langfuse observations. The Anthropic SDK also emits OpenTelemetry spans for each
      // messages call; exporting both would duplicate every generation.
      shouldExportSpan: ({ otelSpan }) => isLangfuseSpan(otelSpan),
    });
    new NodeSDK({ spanProcessors: [processor], resourceDetectors: [] }).start();
    const client = new LangfuseClient({ publicKey, secretKey, baseUrl });
    // Only trust LANGFUSE_PROJECT_ID if it looks like a Langfuse project id; otherwise traceUrl() asks the API.
    const pid = process.env.LANGFUSE_PROJECT_ID;
    g.__touchlineTelemetry = { enabled: true, reason: "ok", baseUrl, projectId: pid && /^c[a-z0-9]{20,}$/.test(pid) ? pid : undefined, processor, client };
  } catch (err) {
    g.__touchlineTelemetry = { enabled: false, reason: `Langfuse failed to start: ${err instanceof Error ? err.message : String(err)}` };
  }
  return g.__touchlineTelemetry;
}

export const telemetry = () => g.__touchlineTelemetry ?? startTelemetry();

const withTimeout = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms))]);

/** Export pending spans and scores. Never throws. */
export async function flushTelemetry(ms = 8000): Promise<{ ok: boolean; error?: string }> {
  const t = telemetry();
  if (!t.enabled) return { ok: false, error: t.reason };
  try {
    await withTimeout(Promise.all([t.processor!.forceFlush(), t.client!.flush()]), ms);
    t.lastError = undefined;
    return { ok: true };
  } catch (err) {
    t.lastError = err instanceof Error ? err.message : String(err);
    return { ok: false, error: t.lastError };
  }
}

/** Langfuse UI URL for a trace: built from LANGFUSE_PROJECT_ID when set, else asked of the Langfuse API. */
export async function traceUrl(traceId: string): Promise<string | undefined> {
  const t = telemetry();
  if (!t.enabled || !traceId) return undefined;
  if (t.projectId) return `${t.baseUrl}/project/${t.projectId}/traces/${traceId}`;
  try {
    const url = await withTimeout(t.client!.getTraceUrl(traceId), 4000);
    const m = url.match(/\/project\/([^/]+)\//);
    if (m) t.projectId = m[1];
    return url;
  } catch {
    return undefined;
  }
}

export async function telemetryStatus() {
  const t = telemetry();
  let template: string | undefined;
  if (t.enabled) {
    const sample = await traceUrl("TRACE_ID");
    template = sample?.replace("TRACE_ID", "{trace_id}");
  }
  return {
    enabled: t.enabled,
    state: !t.enabled ? "disabled" : t.lastError ? "degraded" : "ok",
    reason: t.enabled ? (t.lastError ? `Last export failed: ${t.lastError}` : "Exporting traces to Langfuse") : t.reason,
    trace_url_template: template,
    session_url_template: template && t.projectId ? `${t.baseUrl}/project/${t.projectId}/sessions/{session_id}` : undefined,
  };
}

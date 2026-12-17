export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startTelemetry } = await import("./lib/telemetry");
    const t = startTelemetry();
    console.log(`[touchline] Langfuse tracing: ${t.enabled ? "enabled" : `disabled (${t.reason})`}`);
  }
}

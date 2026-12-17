import { telemetryStatus } from "@/lib/telemetry";

/** Langfuse status for the UI. No keys are returned. */
export async function GET() {
  return Response.json(await telemetryStatus());
}

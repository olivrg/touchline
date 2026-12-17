import { connection } from "next/server";
import { telemetryStatus } from "@/lib/telemetry";

/** Langfuse status for the UI. No keys are returned. Dynamic: status is read per request. */
export async function GET() {
  await connection();
  return Response.json(await telemetryStatus());
}

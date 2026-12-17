import { query } from "@/lib/clickhouse";

/** The stored ClickHouse-backed tool result behind an evidence ref (e.g. R3) from a given run. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const runId = url.searchParams.get("run") ?? "";
  const ref = url.searchParams.get("ref") ?? "";
  const [row] = await query<{ name: string; input: string; output: string; duration_ms: number; seq: number }>(
    `SELECT name, input, output, duration_ms, seq FROM agent_steps
     WHERE run_id = {r:String} AND step = 'tool' AND JSONExtractString(output, 'result_id') = {ref:String} LIMIT 1`,
    { r: runId, ref },
  );
  if (!row) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ run_id: runId, ref, tool: row.name, input: JSON.parse(row.input), result: JSON.parse(row.output), duration_ms: Number(row.duration_ms) });
}

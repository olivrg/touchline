import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { createClient } from "@clickhouse/client";
import { startActiveObservation } from "@langfuse/tracing";

export const ch = createClient({
  url: process.env.CLICKHOUSE_URL ?? "http://localhost:8123",
  username: process.env.CLICKHOUSE_USER ?? "default",
  password: process.env.CLICKHOUSE_PASSWORD ?? "",
  database: process.env.CLICKHOUSE_DB ?? "touchline",
});

/** Set inside an investigation so its ClickHouse queries become Langfuse retriever observations. */
export type Scope = {
  traced: boolean;
  queries: { ms: number; rows: number }[];
  /** Replay boundary of this investigation and a runtime check of every query's time bound against it. */
  clock: number;
  temporal: { bounded: number; unbounded: number; violations: { sql: string; bound: number }[] };
};
export const investigationScope = new AsyncLocalStorage<Scope>();

const TIME_PARAMS = ["to", "clock", "c", "t"];
function checkTemporal(scope: Scope, sql: string, params: Record<string, unknown>) {
  const bounds = TIME_PARAMS.filter((k) => typeof params[k] === "number").map((k) => params[k] as number);
  if (!bounds.length) { scope.temporal.unbounded++; return; } // static metadata: lineups, squad, match info
  scope.temporal.bounded++;
  const max = Math.max(...bounds);
  if (max > scope.clock + 1e-6) scope.temporal.violations.push({ sql: compact(sql).slice(0, 120), bound: max });
}

const compact = (sql: string) => sql.replace(/\s+/g, " ").trim();

async function run<T>(sql: string, params: Record<string, unknown>) {
  const t0 = performance.now();
  const rs = await ch.query({ query: sql, query_params: params, format: "JSONEachRow" });
  const rows = await rs.json<T>();
  let summary: Record<string, string> = {};
  try {
    summary = JSON.parse(String(rs.response_headers["x-clickhouse-summary"] ?? "{}"));
  } catch {}
  return { rows, ms: Math.round(performance.now() - t0), summary };
}

/** Query with measured wall time and ClickHouse's own read statistics (for the Inspector). */
export async function queryWithStats<T>(sql: string, params: Record<string, unknown> = {}) {
  const r = await run<T>(sql, params);
  return { rows: r.rows, ms: r.ms, read_rows: Number(r.summary.read_rows ?? 0), read_bytes: Number(r.summary.read_bytes ?? 0), sql: compact(sql) };
}

export async function query<T>(sql: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const scope = investigationScope.getStore();
  if (!scope) return (await run<T>(sql, params)).rows;
  checkTemporal(scope, sql, params);
  const exec = async () => {
    const r = await run<T>(sql, params);
    scope.queries.push({ ms: r.ms, rows: r.rows.length });
    return r;
  };
  if (!scope.traced) return (await exec()).rows;
  return startActiveObservation(
    "clickhouse.query",
    async (obs) => {
      obs.update({ input: { sql: compact(sql).slice(0, 800), params } });
      const r = await exec();
      obs.update({
        output: { rows: r.rows.length },
        metadata: { duration_ms: r.ms, read_rows: r.summary.read_rows, read_bytes: r.summary.read_bytes, server_elapsed_ns: r.summary.elapsed_ns },
      });
      return r.rows;
    },
    { asType: "retriever" },
  );
}

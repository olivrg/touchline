import "server-only";
import { createClient } from "@clickhouse/client";

export const ch = createClient({
  url: process.env.CLICKHOUSE_URL ?? "http://localhost:8123",
  username: process.env.CLICKHOUSE_USER ?? "default",
  password: process.env.CLICKHOUSE_PASSWORD ?? "",
  database: process.env.CLICKHOUSE_DB ?? "touchline",
});

export async function query<T>(sql: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const rs = await ch.query({ query: sql, query_params: params, format: "JSONEachRow" });
  return rs.json<T>();
}

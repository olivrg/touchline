import { readLedger } from "@/lib/ledger";
import { DEFAULT_MATCH_ID } from "@/lib/match";

/** GET ?session=&t= → ledger entries (with version history) visible at replay time t. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const entries = await readLedger(
    url.searchParams.get("session") ?? "default",
    Number(url.searchParams.get("match") ?? DEFAULT_MATCH_ID),
    Number(url.searchParams.get("t") ?? 1e9),
  );
  return Response.json({ entries });
}

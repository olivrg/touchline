import "server-only";
import { ch, query } from "./clickhouse";

export type LedgerKind = "hypothesis" | "recommendation";
export type LedgerStatus = "active" | "reinforced" | "revised" | "withdrawn" | "inconclusive";

export type EvidenceRef = { ref: string; claim: string };

export type LedgerPayload = {
  evidence: EvidenceRef[];
  alternatives?: { hypothesis: string; status: "rejected" | "unresolved"; reason: string; ref?: string }[];
  trade_offs?: string[];
  observation_ids?: string[];
  supports_entry_id?: string;
  monitoring_criteria?: string[];
  reason?: string; // for reassessments
  previous_statement?: string;
};

export type LedgerVersion = {
  entry_id: string;
  version: number;
  run_id: string;
  t: number;
  clock: string;
  kind: LedgerKind;
  status: LedgerStatus;
  team: string;
  title: string;
  statement: string;
  confidence: string;
  payload: LedgerPayload;
  trace_id: string;
  created_at: string;
};

export type LedgerEntry = LedgerVersion & { history: LedgerVersion[] };

type Row = Omit<LedgerVersion, "payload"> & { payload: string };

/** All entries for a session, as visible at replay time `clock` (versions written later are hidden). */
export async function readLedger(sessionId: string, matchId: number, clock: number): Promise<LedgerEntry[]> {
  const rows = await query<Row>(
    `SELECT entry_id, version, run_id, t, clock, kind, status, team, title, statement, confidence, payload, trace_id, toString(created_at) AS created_at
     FROM ledger
     WHERE session_id = {s:String} AND match_id = {m:UInt32} AND t <= {clock:Float64}
     ORDER BY entry_id, version`,
    { s: sessionId, m: matchId, clock },
  );
  const byId = new Map<string, LedgerVersion[]>();
  for (const r of rows) {
    const v: LedgerVersion = { ...r, t: Number(r.t), version: Number(r.version), payload: JSON.parse(r.payload) };
    byId.set(r.entry_id, [...(byId.get(r.entry_id) ?? []), v]);
  }
  return [...byId.values()]
    .map((history) => ({ ...history[history.length - 1], history }))
    .sort((a, b) => a.history[0].t - b.history[0].t || a.entry_id.localeCompare(b.entry_id));
}

export async function writeLedger(sessionId: string, matchId: number, v: Omit<LedgerVersion, "created_at">) {
  await ch.insert({
    table: "ledger",
    format: "JSONEachRow",
    values: [{ session_id: sessionId, match_id: matchId, ...v, payload: JSON.stringify(v.payload) }],
  });
}

// Prints every observation for the full match, then checks the no-future-leakage invariant:
// detect(clock = c) must equal detect(clock = end) restricted to t <= c, for many c.
import { detect } from "../src/lib/detect";
import { getMatch } from "../src/lib/match";

(async () => {
  const m = await getMatch();
  const full = await detect(m.match_id, m.end_t);
  for (const o of full.observations) {
    console.log(`${o.clock.padEnd(9)} ${o.kind.padEnd(11)} sev ${o.severity.toFixed(2)}  ${o.title}${o.kind === "fact" ? " | " + o.detail : ""}`);
  }
  console.log(`\n${full.observations.length} items: ${full.observations.filter((o) => o.kind === "fact").length} facts, ${full.observations.filter((o) => o.kind === "observation").length} observations`);

  let bad = 0;
  for (let c = 120; c <= m.end_t; c += 137) {
    const live = await detect(m.match_id, c);
    const a = JSON.stringify(live.observations);
    const b = JSON.stringify(full.observations.filter((o) => o.t <= c));
    if (a !== b) { bad++; console.log(`MISMATCH at t=${c}`); }
    if (live.buckets.some((r) => r.b * 300 > c)) { bad++; console.log(`FUTURE BUCKET at t=${c}`); }
  }
  console.log(bad ? `LEAKAGE CHECK FAILED (${bad})` : "Leakage check passed: live detection equals hindsight detection truncated at the clock, at 43 clock points.");
  process.exit(bad ? 1 : 0);
})();

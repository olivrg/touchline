import { bucketCounts, aggregate } from "../src/lib/metrics";
import { getMatch, clockLabel } from "../src/lib/match";
(async () => {
  const m = await getMatch();
  const teams: [string, string] = [m.home_team, m.away_team];
  const rows = await bucketCounts(m.match_id, m.end_t);
  const last = Math.max(...rows.map((r) => r.b));
  const f = (v: number | null) => (v == null ? "  -  " : v.toFixed(2).padStart(5));
  for (let k = 3; k <= last; k++) {
    const cur = aggregate(rows, teams, k - 1, k), prev = aggregate(rows, teams, k - 3, k - 2);
    const line = teams.map((tm) => {
      const c = cur[tm], p = prev[tm];
      return `${tm.slice(0, 3)} poss ${f(p.possession_share)}>${f(c.possession_share)} tilt ${f(p.field_tilt)}>${f(c.field_tilt)} pc ${f(p.pass_completion)}>${f(c.pass_completion)} prog ${p.progressive_actions}>${c.progressive_actions} xg ${f(p.xg)}>${f(c.xg)} pOH ${p.pressures_opp_half}>${c.pressures_opp_half} dh ${p.def_height}>${c.def_height} hr ${p.high_regains}>${c.high_regains}`;
    });
    console.log(clockLabel((k + 1) * 300, m.period_offsets), "|", line.join(" || "));
  }
  process.exit(0);
})();

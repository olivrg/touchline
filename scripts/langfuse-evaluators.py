"""Create Touchline's three LLM-as-a-judge evaluators and their observation rules in Langfuse (idempotent by name).

Usage: python3 -I scripts/langfuse-evaluators.py [model]
Reads LANGFUSE_* from .env.local. Requires an LLM connection in the Langfuse project (provider "anthropic").
"""
import base64, json, re, sys, urllib.request

env = {}
for line in open(".env.local"):
    m = re.match(r"\s*([A-Z_]+)\s*=\s*(.*)\s*$", line)
    if m and not line.lstrip().startswith("#"):
        env[m.group(1)] = m.group(2).strip().strip('"').strip("'")
BASE = env["LANGFUSE_BASE_URL"].rstrip("/")
AUTH = "Basic " + base64.b64encode(f"{env['LANGFUSE_PUBLIC_KEY']}:{env['LANGFUSE_SECRET_KEY']}".encode()).decode()
MODEL = sys.argv[1] if len(sys.argv) > 1 else "claude-sonnet-5-5"


def call(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method, headers={"Authorization": AUTH, "Content-Type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        raise SystemExit(f"{method} {path} -> {e.code}: {e.read()[:800].decode()}")


SYSTEM = ("You audit Touchline, an AI football tactical analyst. Its conclusions must rest on deterministic ClickHouse results "
          "from StatsBomb event data, bounded by a replay clock. Judge strictly and only from the material provided.")
SCALE = "Return a number between 0 and 1: 1 = fully meets the standard, 0.5 = partly, 0 = fails."
EVALUATORS = [
    {
        "name": "evidence_faithfulness",
        "rule": "ledger.write",
        "user": "EVIDENCE CITED (claims with the underlying ClickHouse results or data-feed observations):\n{{input}}\n\nLEDGER ENTRY WRITTEN:\n{{output}}\n\n"
                "Score how faithfully the entry reflects the cited evidence: the right metric, team, time window, numbers and direction of change, "
                "with no claims the evidence does not support.",
        "value": SCALE,
        "reason": "In 1-3 sentences, name the specific evidence that supports or contradicts the entry.",
    },
    {
        "name": "causal_discipline",
        "rule": "ledger.write",
        "user": "EVIDENCE CITED:\n{{input}}\n\nLEDGER ENTRY WRITTEN:\n{{output}}\n\n"
                "Score whether the entry avoids unsupported causal claims. Timing or correlation (for example a substitution followed by a change) "
                "must not be presented as cause unless the evidence shows a mechanism; hypotheses must be framed as hypotheses, with confidence "
                "that fits the evidence and sample size.",
        "value": SCALE,
        "reason": "In 1-3 sentences, quote any causal wording and say whether the evidence supports it.",
    },
    {
        "name": "reassessment_quality",
        "rule": "reassessment",
        "user": "CONTEXT (original assessment with the evidence and monitoring criteria set at the time, the previous version, and the new evidence now available):\n{{input}}\n\n"
                "VERDICT (reinforced, revised, withdrawn or inconclusive) WITH REASON:\n{{output}}\n\n"
                "Score whether the verdict and reason are appropriate given the new evidence and the monitoring criteria. Penalise reinforcing despite "
                "contrary evidence, withdrawing without cause, or certainty the evidence lacks; 'inconclusive' is correct when the evidence is insufficient.",
        "value": SCALE,
        "reason": "In 1-3 sentences, say which new evidence or monitoring criterion the verdict does or does not follow.",
    },
]

existing = {e["name"]: e for e in call("GET", "/api/public/v2/evaluators").get("data", [])}
rules = {r["name"]: r for r in call("GET", "/api/public/v2/evaluation-rules").get("data", [])}
for ev in EVALUATORS:
    if ev["name"] in existing:
        eid = existing[ev["name"]]["id"]
        print(f"evaluator {ev['name']}: exists ({eid})")
    else:
        created = call("POST", "/api/public/v2/evaluators", {
            "name": ev["name"], "type": "llm_as_judge",
            "description": f"Touchline LLM-as-a-judge on '{ev['rule']}' observations.",
            "prompt": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": ev["user"]}],
            "modelConfig": {"provider": "anthropic", "model": MODEL},
            "variableMapping": [{"variable": "input", "source": "input"}, {"variable": "output", "source": "output"}],
            "outputDefinition": {"dataType": "NUMERIC", "minValue": 0, "maxValue": 1, "scoreValueInstructions": ev["value"], "scoreReasoningInstructions": ev["reason"]},
        })
        eid = created["id"]
        print(f"evaluator {ev['name']}: created ({eid}, model {MODEL})")
    rule_name = f"touchline {ev['name']} on {ev['rule']}"
    if rule_name in rules:
        print(f"  rule '{rule_name}': exists ({rules[rule_name]['id']}, enabled={rules[rule_name].get('enabled')})")
        continue
    rule = call("POST", "/api/public/v2/evaluation-rules", {
        "name": rule_name, "target": "observation", "enabled": True,
        "filter": [{"type": "stringOptions", "column": "name", "operator": "any of", "value": [ev["rule"]]}],
        "evaluatorAssignments": [{"evaluatorId": eid}],
    })
    print(f"  rule '{rule_name}': created ({rule['id']}, enabled={rule.get('enabled')})")

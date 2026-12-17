import json, sys, urllib.request, time, os
t, since, session = float(sys.argv[1]), float(sys.argv[2]), sys.argv[3]
question = sys.argv[4] if len(sys.argv) > 4 else None
extra = {k: v for k, v in {"effort": os.environ.get("TL_EFFORT"), "budget": int(os.environ["TL_BUDGET"]) if os.environ.get("TL_BUDGET") else None}.items() if v}
body = json.dumps({"t": t, "since_t": since, "session_id": session, **extra, **({"question": question} if question else {})}).encode()
req = urllib.request.Request("http://localhost:3000/api/investigate", data=body, headers={"content-type": "application/json"})
t0 = time.time(); think = text = ""
with urllib.request.urlopen(req, timeout=600) as r:
    for raw in r:
        line = raw.decode().strip()
        if not line.startswith("data: "): continue
        e = json.loads(line[6:]); k = e["type"]
        if k == "thinking": think += e["text"]; continue
        if k == "text": text += e["text"]; continue
        if think: print(f"  [thinking] {think.strip()[:400]}"); think = ""
        if k == "run": print(f"RUN {e['clock']} trigger={e['trigger']} items={len(e['items'])}")
        elif k == "turn": print(f"--- turn {e['n']} ({time.time()-t0:.0f}s)")
        elif k == "tool_call": print(f"  CALL {e['name']} {json.dumps(e['input'])[:220]}")
        elif k == "tool_result":
            c = e["content"]; s = json.dumps(c)
            print(f"  {'ERR ' if e['is_error'] else 'OK  '}{e['name']} {e.get('result_id') or ''} {e['ms']}ms {s[:300] if e['is_error'] else len(s)}")
        elif k == "ledger":
            en = e["entry"]; print(f"  LEDGER {en['entry_id']} v{en['version']} {en['kind']} {en['status']} [{en['confidence']}] {en['team']}: {en['title']}\n     {en['statement']}")
        elif k == "done": print(f"QUALITY {json.dumps({k: v['value'] for k, v in (e.get('quality') or {}).items()})} temporal={e.get('temporal')}"); print(f"DONE {e['stop_reason']} audit={e.get('audit')} obs={e.get('observability')} rejections={e.get('validation')} reassess={[(r['entry_id'],r['verdict']) for r in e.get('reassessments',[])]} {e['ms']/1000:.0f}s usage={e['usage']}\nBRIEFING: {text.strip() or e['final_text']}")
        elif k == "error": print("ERROR", e["message"])

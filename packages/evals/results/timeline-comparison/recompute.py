"""Independent recomputation of the deciding numbers (stdlib only), written apart from the analysis code.

Usage: python3 -I recompute.py <answers.jsonl> <team-test chatter-2000 folder> <freeze.json> <analysis-test.json> <out dir>
Reads the raw answers with their grades and evidence beside them, the workspaces' questions and streams, and the freeze;
writes output.txt and output.json to the out dir.
"""
import json
import math
import os
import re
import statistics
import sys
from datetime import datetime, timezone
from fractions import Fraction

if len(sys.argv) != 6:
    sys.exit(__doc__)
ANSWERS, QROOT, FREEZE, ANALYSIS, HERE = sys.argv[1:]
GRADES = ANSWERS + ".grades.jsonl"
EVIDENCE = ANSWERS + ".evidence.jsonl"
WORKSPACES = ["team-%d" % i for i in range(2001, 2021)]
STREAMS = ["slack.jsonl", "meetings.jsonl", "docs.jsonl", "linear.jsonl", "github.jsonl"]
MEDIAN_VERSIONS = ["timeline-full", "wide-full", "rag-wide"]

notes = []


def jsonl(path):
    with open(path) as f:
        for line in f:
            if line.strip():
                yield json.loads(line)


_ISO = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$")


def parse_time(s):
    m = _ISO.match(s)
    if not m:
        raise ValueError("unparsed time %r" % s)
    base, frac, tz = m.groups()
    frac = (frac or "").ljust(6, "0")
    # Digits past microseconds ride along in the tuple so ordering stays exact.
    tz = "+00:00" if tz == "Z" else tz
    dt = datetime.fromisoformat(base + "." + frac[:6] + tz).astimezone(timezone.utc)
    return (dt, frac[6:])


# ---- questions
questions = {}
for ws in WORKSPACES:
    with open(os.path.join(QROOT, ws, "questions.json")) as f:
        qs = json.load(f)
    for q in qs:
        key = (ws, q["id"])
        if key in questions:
            raise SystemExit("duplicate question %r" % (key,))
        questions[key] = q

# ---- streams: last event time per (source, objectId), per workspace
last_event = {}
for ws in WORKSPACES:
    ends = {}
    for name in STREAMS:
        path = os.path.join(QROOT, ws, name)
        if not os.path.exists(path):
            notes.append("missing stream %s/%s" % (ws, name))
            continue
        for ev in jsonl(path):
            t = ev.get("occurredAt")
            if t is None:
                notes.append("event without occurredAt in %s/%s" % (ws, name))
                continue
            k = (ev["source"], ev["objectId"])
            pt = parse_time(t)
            if k not in ends or pt > ends[k]:
                ends[k] = pt
    last_event[ws] = ends

# ---- evidence hits (the 8 shared excerpts)
hits = {}
hit_count_issues = 0
for row in jsonl(EVIDENCE):
    key = (row["workspace"], row["questionId"])
    if key in hits:
        notes.append("duplicate evidence line %r (last kept)" % (key,))
    ex = row.get("excerpts") or []
    if len(ex) != 8:
        hit_count_issues += 1
    s = set()
    for e in ex:
        for oid in e["objectIds"]:
            s.add((e["source"], oid))
    hits[key] = s
if hit_count_issues:
    notes.append("%d evidence lines do not have exactly 8 excerpts" % hit_count_issues)

# ---- newestShown per question
newest_shown = {}
partial_events = 0
no_hits_line = 0
for key, q in questions.items():
    ws = key[0]
    ev = q.get("evidence") or []
    timed = []
    for e in ev:
        k = (e["source"], e["objectId"])
        if k in last_event[ws]:
            timed.append((last_event[ws][k], k))
    if not ev or not timed:
        newest_shown[key] = None
        continue
    if len(timed) != len(ev):
        partial_events += 1
    top = max(t for t, _ in timed)
    newest = {k for t, k in timed if t == top}
    if key not in hits:
        no_hits_line += 1
        newest_shown[key] = None
        continue
    newest_shown[key] = "yes" if newest & hits[key] else "no"
if partial_events:
    notes.append("%d questions have some evidence objects without events (newest taken among the rest)" % partial_events)
if no_hits_line:
    notes.append("%d questions with evidence have no evidence-file line (treated as no value)" % no_hits_line)

# ---- answers and last grades
answers = {}
for row in jsonl(ANSWERS):
    key = (row["workspace"], row["questionId"], row["version"])
    if key in answers:
        notes.append("repeat answer %r: first run kept" % (key,))
        continue
    answers[key] = row
last_grade = {}
for row in jsonl(GRADES):
    last_grade[(row["workspace"], row["questionId"], row["version"])] = row["verdict"]


def correct(key):
    a = answers[key]
    return a.get("error") is None and last_grade.get(key) == "correct"


# ---- conditions
def label_value(key, label):
    q = questions[key]
    if label == "newestShown":
        v = newest_shown[key]
    elif label == "kind":
        v = q["kind"]
    else:
        v = q["labels"].get(label)
    if v is None:
        return "none"
    if v is True:
        return "true"
    if v is False:
        return "false"
    return str(v)


def keep(key, conds):
    for c in conds:
        if c == "primary":
            if questions[key]["labels"].get("primary") is not True:
                return False
        elif "!=" in c:
            lab, val = c.split("!=", 1)
            if label_value(key, lab) == val:
                return False
        elif "=" in c:
            lab, val = c.split("=", 1)
            if label_value(key, lab) != val:
                return False
        else:
            raise SystemExit("unknown condition %r" % c)
    return True


def mcnemar(b, c):
    n = b + c
    if n == 0:
        return 1.0
    m = min(b, c)
    tail = Fraction(sum(math.comb(n, k) for k in range(m + 1)), 2 ** n)
    return float(min(Fraction(1), 2 * tail))


def compare(spec):
    pair, *conds = spec.split("@")
    first, second = pair.split(",")
    n = b = c = fc = sc = 0
    for key in questions:
        if not keep(key, conds):
            continue
        k1, k2 = key + (first,), key + (second,)
        if k1 not in answers or k2 not in answers:
            continue
        n += 1
        x, y = correct(k1), correct(k2)
        fc += x
        sc += y
        if x and not y:
            b += 1
        elif y and not x:
            c += 1
    return {
        "name": spec, "n": n, "firstCorrect": fc, "secondCorrect": sc,
        "firstOnly": b, "secondOnly": c,
        "difference": (b - c) / n if n else None,
        "pValue": mcnemar(b, c),
    }


def holm(ps):
    m = len(ps)
    order = sorted(range(m), key=lambda i: ps[i])
    adj = [None] * m
    running = 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (m - rank) * ps[i]))
        adj[i] = running
    return adj


with open(FREEZE) as f:
    freeze = json.load(f)
deciding = [compare(s) for s in freeze["deciding"]]
for r, h in zip(deciding, holm([r["pValue"] for r in deciding])):
    r["holmP"] = h
harm = [compare(s) for s in freeze["harm"]]
for r in harm:
    r["holmP"] = None

medians = {}
for v in MEDIAN_VERSIONS:
    ms = [a["ms"] for (ws, qid, ver), a in answers.items() if ver == v and a.get("error") is None and a.get("ms") is not None]
    medians[v] = {"count": len(ms), "medianMs": statistics.median(ms)}

# ---- the analysis file, for comparison only
with open(ANALYSIS) as f:
    analysis = json.load(f)
acomp = {c["name"]: c for c in analysis["comparisons"]}
atime = {t["version"]: t for t in analysis["timeAndCost"]}

FIELDS = ["n", "firstOnly", "secondOnly", "difference", "pValue", "holmP"]


def same(a, b):
    if a is None or b is None:
        return a is None and b is None
    return abs(a - b) <= 1e-9 * max(1.0, abs(a), abs(b))


mismatches = []
lines = []
lines.append("Comparison | field | mine | analysis")
for r in deciding + harm:
    a = acomp.get(r["name"])
    if a is None:
        mismatches.append("%s: not in analysis file" % r["name"])
        continue
    for fld in FIELDS:
        mine, theirs = r[fld], a.get(fld)
        flag = "" if same(mine, theirs) else "   <-- MISMATCH"
        if flag:
            mismatches.append("%s %s: mine %r, analysis %r" % (r["name"], fld, mine, theirs))
        lines.append("%s | %s | %r | %r%s" % (r["name"], fld, mine, theirs, flag))
lines.append("")
lines.append("Version | answers without error | my median ms | analysis median ms")
for v in MEDIAN_VERSIONS:
    theirs = atime.get(v, {}).get("medianMs")
    flag = "" if same(medians[v]["medianMs"], theirs) else "   <-- MISMATCH"
    if flag:
        mismatches.append("%s medianMs: mine %r, analysis %r" % (v, medians[v]["medianMs"], theirs))
    lines.append("%s | %d | %r | %r%s" % (v, medians[v]["count"], medians[v]["medianMs"], theirs, flag))

# Explaining the median mismatch: `ms` excludes retrieval (some rows have ms < retrievalMs),
# so also show the median of ms + retrievalMs, the whole answer time.
lines.append("")
lines.append("Check: median of ms + retrievalMs (answers without error) | analysis median ms | rows with ms < retrievalMs")
whole = {}
for v in MEDIAN_VERSIONS:
    rows = [a for (ws, qid, ver), a in answers.items() if ver == v and a.get("error") is None]
    whole[v] = statistics.median([a["ms"] + (a.get("retrievalMs") or 0) for a in rows])
    below = sum(1 for a in rows if a["ms"] < (a.get("retrievalMs") or 0))
    lines.append("%s | %r | %r | %d" % (v, whole[v], atime.get(v, {}).get("medianMs"), below))


def rule(version):
    prim = next(r for r in deciding if r["name"] == "%s,rag-wide@primary" % version)
    hm = next(r for r in harm if r["name"].startswith("%s,rag-wide@" % version))
    gap = medians[version]["medianMs"] - medians["rag-wide"]["medianMs"]
    gap_whole = whole[version] - whole["rag-wide"]
    c1 = prim["difference"] >= 0.05 and prim["holmP"] < 0.05
    c2 = hm["difference"] >= -0.01
    c3 = gap <= 300
    return {
        "beatsByFivePointsHolm": c1, "primaryDifference": prim["difference"], "primaryHolmP": prim["holmP"],
        "harmWithinOnePoint": c2, "harmDifference": hm["difference"],
        "medianGapMs": gap, "medianWithin300": c3,
        "passes": c1 and c2 and c3,
        "medianGapMsWithRetrieval": gap_whole, "passesWithRetrievalTime": c1 and c2 and gap_whole <= 300,
    }


outcome = {"A (timeline-full vs rag-wide)": rule("timeline-full"), "B (wide-full vs rag-wide)": rule("wide-full")}

ns_counts = {"yes": 0, "no": 0, None: 0}
for k, v in newest_shown.items():
    ns_counts[v] += 1

lines.append("")
lines.append("newestShown over all %d questions: yes %d, no %d, no value %d" % (len(questions), ns_counts["yes"], ns_counts["no"], ns_counts[None]))
lines.append("")
lines.append("Rule:")
for name, o in outcome.items():
    lines.append("%s: %s" % (name, json.dumps(o)))
lines.append("")
lines.append("Notes: " + ("; ".join(notes) if notes else "none"))
lines.append("Mismatches: " + (str(len(mismatches)) if mismatches else "none"))
for m in mismatches:
    lines.append("  " + m)

text = "\n".join(lines) + "\n"
with open(os.path.join(HERE, "output.txt"), "w") as f:
    f.write(text)
with open(os.path.join(HERE, "output.json"), "w") as f:
    json.dump({"deciding": deciding, "harm": harm, "medians": medians, "rule": outcome,
               "newestShown": {"yes": ns_counts["yes"], "no": ns_counts["no"], "none": ns_counts[None]},
               "notes": notes, "mismatches": mismatches}, f, indent=1)
sys.stdout.write(text)

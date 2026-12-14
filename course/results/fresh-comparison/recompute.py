"""Independent recomputation of the fresh comparison's verdicts (stdlib only), written apart from the analysis code.

Usage: python3 -I recompute.py <fresh.jsonl> <folder of the team-4001..team-4020 workspaces> <freeze.json>
Reads the raw answers and their grades, the workspaces' questions and the freeze, and prints the numbers the verdicts rest on.
"""
import json
import math
import random
import statistics
import sys

if len(sys.argv) != 4:
    sys.exit(__doc__)
ANSWERS, ROOT, FREEZE = sys.argv[1:]
WORKSPACES = ["team-%d" % seed for seed in range(4001, 4021)]


def jsonl(path):
    with open(path) as f:
        return [json.loads(line) for line in f if line.strip()]


questions = {}
for name in WORKSPACES:
    with open("%s/%s/questions.json" % (ROOT, name)) as f:
        for q in json.load(f):
            questions[(name, q["id"])] = q
answers = {(a["workspace"], a["questionId"], a["version"]): a for a in jsonl(ANSWERS)}
grades = {(g["workspace"], g["questionId"], g["version"]): g["verdict"] for g in jsonl(ANSWERS + ".grades.jsonl")}
with open(FREEZE) as f:
    freeze = json.load(f)


def right(key):
    return answers[key]["error"] is None and grades.get(key) == "correct"


def scope_holds(q, scope):
    """A scope such as primary, kind!=changed or staleContainer=true, read as the freeze writes it."""
    for part in scope:
        if part == "primary":
            if q["labels"].get("primary") is not True:
                return False
        elif "!=" in part:
            key, value = part.split("!=")
            if str(q.get(key, q["labels"].get(key))) == value:
                return False
        else:
            key, value = part.split("=")
            if str(q.get(key, q["labels"].get(key))).lower() != value:
                return False
    return True


def exact_mcnemar(b, c):
    n, k = b + c, min(b, c)
    if n == 0:
        return 1.0
    tail = sum(math.comb(n, i) for i in range(k + 1)) / 2**n
    return min(1.0, 2 * tail)


def holm(ps):
    order = sorted(range(len(ps)), key=lambda i: ps[i])
    out, running = [0.0] * len(ps), 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (len(ps) - rank) * ps[i]))
        out[i] = running
    return out


def compare(name):
    pair, *scope = name.split("@")
    first, second = pair.split(",")
    keys = [k for k, q in questions.items() if scope_holds(q, scope)]
    wins = sum(right((*k, first)) and not right((*k, second)) for k in keys)
    losses = sum(right((*k, second)) and not right((*k, first)) for k in keys)
    by_workspace = {name: [0, 0] for name in WORKSPACES}
    for k in keys:
        by_workspace[k[0]][0] += right((*k, first)) - right((*k, second))
        by_workspace[k[0]][1] += 1
    rng = random.Random(1)
    draws = []
    for _ in range(10000):
        pick = [by_workspace[rng.choice(WORKSPACES)] for _ in WORKSPACES]
        draws.append(sum(d for d, _ in pick) / max(1, sum(n for _, n in pick)))
    draws.sort()
    return {"n": len(keys), "wins": wins, "losses": losses, "diff": (wins - losses) / len(keys), "low": draws[249], "high": draws[9749]}


print("Primary accuracy by the judge, an error counting as wrong:")
versions = sorted({k[2] for k in answers})
for v in versions:
    keys = [k for k, q in questions.items() if q["labels"].get("primary") is True]
    print("  %-15s %d of %d = %.1f%%" % (v, sum(right((*k, v)) for k in keys), len(keys), 100 * sum(right((*k, v)) for k in keys) / len(keys)))

print("\nDeciding comparisons (wins / losses, difference, interval by a separate bootstrap, Holm p, holds at +5 points and p<0.05):")
rows = [(n, compare(n)) for n in freeze["deciding"]]
adjusted = holm([exact_mcnemar(c["wins"], c["losses"]) for _, c in rows])
for (n, c), p in zip(rows, adjusted):
    held = c["diff"] >= 0.05 and p < 0.05
    print("  %-50s %3d / %3d  %+.1f [%+.1f, %+.1f]  p=%.3g  %s" % (n, c["wins"], c["losses"], 100 * c["diff"], 100 * c["low"], 100 * c["high"], p, "holds" if held else "does not hold"))

print("\nChecks of no harm (holds when the interval's low end is at or above -2 points):")
for n in freeze["noHarm"]:
    c = compare(n)
    print("  %-50s %3d / %3d  %+.1f [%+.1f, %+.1f]  %s" % (n, c["wins"], c["losses"], 100 * c["diff"], 100 * c["low"], 100 * c["high"], "holds" if c["low"] >= -0.02 else "does not hold"))

print("\nMedian time from the question to the end of the answer (retrieval plus answer), in ms:")
medians = {}
for v in versions:
    medians[v] = statistics.median(a["retrievalMs"] + a["ms"] for k, a in answers.items() if k[2] == v and a["error"] is None)
    print("  %-15s %.0f" % (v, medians[v]))
print("  decision-index against rag-wide: %+.0f ms; timeline-full against rag-new: %+.0f ms" % (
    medians["decision-index"] - medians["rag-wide"], medians["timeline-full"] - medians["rag-new"]))

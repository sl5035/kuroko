"""Counts, on the questions a filtered workspace folder holds, how many each kept run answered right, and how each answer of the fixed
run ended in its home: its state, its kinds of lines and whether a deeper search followed. Prints counts and ids, never answer text.
Usage: python3 -I compare.py <filtered workspaces dir> <homes dir> <fixed answers file> <name>=<kept answers file> [...]
"""
import json, os, shutil, sqlite3, sys, tempfile

ws, homes, fixed, kept = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]


def grades(answers):
    return {(r["workspace"], r["questionId"]): r["verdict"] for r in map(json.loads, open(f"{answers}.grades.jsonl"))}


def costs(answers):
    return {(r["workspace"], r["questionId"]): r["costUsd"] or 0 for r in map(json.loads, open(answers))}


questions = []
for name in sorted(os.listdir(ws)):
    for q in json.load(open(os.path.join(ws, name, "questions.json"))):
        questions.append((name, q["id"], q["question"]))
runs = [tuple(k.split("=", 1)) for k in kept] + [("fixed", fixed)]
verdicts = {name: grades(f) for name, f in runs}
spent = {name: costs(f) for name, f in runs}
print("questions", len(questions))
for name, _ in runs:
    v = [verdicts[name].get((w, q)) for w, q, _ in questions]
    c = [spent[name].get((w, q), 0) for w, q, _ in questions]
    print(f"{name}: {v.count('correct')} of {len(v)} correct, {v.count('incorrect')} incorrect, {v.count(None)} ungraded; answers cost ${sum(c):.4f}")

ended = {}
tmp = tempfile.mkdtemp()
for name in sorted({w for w, _, _ in questions}):
    copy = os.path.join(tmp, name)
    shutil.copytree(os.path.join(homes, name, "home", "db"), copy)
    db = sqlite3.connect(os.path.join(copy, "kuroko.db"))
    for w, qid, text in questions:
        if w != name:
            continue
        # The fixed run's answer is the last one asked of this question in the home.
        row = db.execute(
            "select state, lines_json, follow_up_at from answer where question = ? order by asked_at desc limit 1", (text,)
        ).fetchone()
        lines = json.loads(row[1]) if row and row[1] else []
        kinds = "".join("H" if l.get("kind") == "headline" else "b" for l in lines)
        ended[(w, qid)] = (row[0] if row else None, kinds, row is not None and row[2] is not None)
    db.close()
shutil.rmtree(tmp)

deep = sum(1 for e in ended.values() if e[2])
print(f"fixed run: {deep} of {len(ended)} followed by a deeper search")
print("fixed states:", {s: sum(1 for e in ended.values() if e[0] == s) for s in sorted({e[0] for e in ended.values()}, key=str)})
print("fixed answers whose lines hold no headline:", sum(1 for e in ended.values() if e[1] and "H" not in e[1]))
names = [n for n, _ in runs]
print("per question:", " ".join(names), "| fixed state, lines, deeper search")
for w, qid, _ in questions:
    cells = " ".join(str(verdicts[n].get((w, qid))) for n in names)
    print(f"  {w} {qid}: {cells} | {ended[(w, qid)]}")

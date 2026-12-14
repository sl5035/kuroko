"""Copies workspace folders, keeping in questions.json only the questions that ask who held a tracker item on a given day.

The loaded files (*.jsonl, workspace.json) are copied byte for byte, so a prepared home's workspace hash still matches.
With --first, only the first such question of each workspace is kept.
Usage: python3 -I only_on_day.py [--first] <source workspaces dir> <target dir> <seed> [<seed> ...]
"""
import json, os, shutil, sys

args = sys.argv[1:]
first = args[:1] == ["--first"]
src, dst, seeds = args[first], args[first + 1], args[first + 2:]
total = 0
for seed in seeds:
    name = f"team-{seed}"
    s, d = os.path.join(src, name), os.path.join(dst, name)
    os.makedirs(d, exist_ok=False)
    for f in os.listdir(s):
        if f != "questions.json":
            shutil.copy2(os.path.join(s, f), os.path.join(d, f))
    questions = json.load(open(os.path.join(s, "questions.json")))
    kept = [q for q in questions if q["labels"].get("asks") == "tracker-on-day"]
    kept = kept[:1] if first else kept
    json.dump(kept, open(os.path.join(d, "questions.json"), "w"), indent=2)
    total += len(kept)
    print(name, len(kept))
print("questions kept", total)

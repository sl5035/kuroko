"""What the fresh comparison's preparation and run cost, from its own records: summarize.py <run folder> [--out <folder>].

Prints the dollars spent so far against the cap. With --out, writes <out>/prepared.json, each data folder's preparation with the
part its embeddings cost, and <out>/spend.json, the dollars of each step. Reads only, calls no model.
"""
import argparse
import glob
import json
import os
import re

# text-embedding-3-small's price in dollars per million input tokens, as the freezes' model catalog gives it.
EMBEDDING_USD_PER_MILLION = 0.02
CAP = 150


def prepared(run):
    homes = []
    for path in sorted(glob.glob(os.path.join(run, "homes", "*", "on.prepared.json"))):
        kept = json.load(open(path))
        tokens = 0
        with open(os.path.join(os.path.dirname(path), "on.cassette.jsonl")) as f:
            for line in f:
                call = json.loads(line)
                if call.get("kind") == "embed":
                    tokens += call.get("inputTokens", 0)
        homes.append(
            {
                "workspace": kept["workspace"],
                "units": kept["units"],
                "chunks": kept["chunks"],
                "stored": kept["stored"],
                "unanswered": kept["unanswered"],
                "costUsd": kept["costUsd"],
                "embeddingUsd": tokens * EMBEDDING_USD_PER_MILLION / 1e6,
                "seconds": kept["seconds"],
                "commit": kept["commit"],
            }
        )
    return {"homes": homes}


def spend(run, homes):
    answers = 0.0
    for path in glob.glob(os.path.join(run, "answers", "group-*.jsonl")):
        if path.endswith((".grades.jsonl", ".evidence.jsonl", ".hand.jsonl")):
            continue
        with open(path) as f:
            answers += sum(json.loads(line).get("costUsd") or 0 for line in f if line.strip())
    graded = 0.0
    for path in glob.glob(os.path.join(run, "logs", "*.grade.log")):
        for line in open(path):
            found = re.match(r"the calls cost ([0-9.]+) dollars", line)
            if found:
                graded += float(found.group(1))
    index = 0.0
    summary = os.path.join(run, "picks.summary.json")
    if os.path.exists(summary):
        index = sum(w["notesUsd"] + w["embeddingUsdNow"] for w in json.load(open(summary))["workspaces"])
    prepare = sum(h["costUsd"] for h in homes["homes"])
    total = prepare + index + answers + graded
    return {"prepare": prepare, "index": index, "answers": answers, "grade": graded, "total": total, "cap": CAP}


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("run")
    parser.add_argument("--out")
    args = parser.parse_args()
    homes = prepared(args.run)
    spent = spend(args.run, homes)
    print(", ".join(f"{k} {v:.2f}" for k, v in spent.items()))
    if args.out:
        os.makedirs(args.out, exist_ok=True)
        for stem, data in (("prepared", homes), ("spend", spent)):
            with open(os.path.join(args.out, f"{stem}.json"), "w") as f:
                json.dump(data, f, indent=2)
                f.write("\n")


if __name__ == "__main__":
    main()

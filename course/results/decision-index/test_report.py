"""What a run of rag-deep and decision-index came to beyond the repository's own analysis.

The repository's analyze command decides: accuracy by the AI grader, the paired comparisons and their p values. This adds what it
does not hold for these two versions: whether the chunk that states the gold answer was among those each version was shown, how
right each was when it was and when it was not, how much of the gold the index flagged and where it ranked, an interval over
workspaces, and the kinds of question beside the primary ones. It calls no model and needs no key.

usage: python3 test_report.py --answers <file> [--answers <file> ...] --baseline <answers file> --workspaces <dir> --homes <dir>
           --picks <file> --cache <dir> --script <decision_index.py> --out <file.json>
"""
import argparse
import importlib.util
import json
import math
import os
import re
from collections import defaultdict

import numpy as np

BOOTSTRAP_SEED = 20261207
BOOTSTRAP_RESAMPLES = 10_000
EVIDENCE_OF = {"rag-deep": "deep", "decision-index": "picked"}
BASELINE = "rag-wide"


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def topic_slug(question):
    project = slug(question["labels"]["project"])
    rest = question["id"][len(project) + 1 :]
    for asks in ("now-", "before-", "when-"):
        if rest.startswith(asks):
            return rest[len(asks) :].lower()
    return None


def gold_chunks(question, chunks):
    """The chunks that state the gold answer: those holding an object of its evidence, and of a document the one under the topic's heading."""
    want = topic_slug(question)
    out = set()
    for evidence in question.get("evidence") or []:
        for chunk in chunks:
            if evidence["objectId"] not in chunk["objectIds"]:
                continue
            if chunk["unit_kind"] == "document":
                heading = chunk["title"].split(" › ")[-1] if " › " in chunk["title"] else ""
                if slug(heading) == want:
                    out.add(chunk["id"])
            else:
                out.add(chunk["id"])
    return out


def lines_of(file):
    with open(file) as f:
        return [json.loads(line) for line in f if line.strip()]


def wilson(correct, n):
    if n == 0:
        return None
    z = 1.959963984540054
    p = correct / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return dict(low=centre - half, high=centre + half)


def over_workspaces(cells):
    """The 95% interval of an accuracy pooled over workspaces, drawing whole workspaces again: cells are (correct, n) for each."""
    if not cells:
        return None
    random = np.random.default_rng(BOOTSTRAP_SEED)
    table = np.array(cells, dtype=np.float64)
    drawn = random.integers(0, len(table), size=(BOOTSTRAP_RESAMPLES, len(table)))
    sums = table[drawn].sum(axis=1)
    shares = sums[:, 0] / sums[:, 1]
    return dict(low=float(np.percentile(shares, 2.5)), high=float(np.percentile(shares, 97.5)))


def share(correct, n):
    return None if n == 0 else correct / n


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--answers", action="append", required=True)
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--workspaces", required=True)
    parser.add_argument("--homes", required=True)
    parser.add_argument("--picks", required=True)
    parser.add_argument("--cache", required=True)
    parser.add_argument("--script", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    spec = importlib.util.spec_from_file_location("decision_index", args.script)
    method = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(method)
    # The index's replies are read from what the run kept; a missing one would be asked for, and without a key that stops the report.
    os.environ.pop("OPENAI_API_KEY", None)

    answers, grades, shown = {}, {}, defaultdict(dict)
    for file in args.answers:
        for line in lines_of(file):
            if line["version"] in EVIDENCE_OF:
                answers[(line["workspace"], line["questionId"], line["version"])] = line
        for line in lines_of(f"{file}.grades.jsonl"):
            grades[(line["workspace"], line["questionId"], line["version"])] = line["verdict"] == "correct"
        for line in lines_of(f"{file}.evidence.jsonl"):
            for version, field in EVIDENCE_OF.items():
                if field in line:
                    shown[version][(line["workspace"], line["questionId"])] = [one["chunkId"] for one in line[field]["shown"]]
    baseline = {}
    for line in lines_of(args.baseline):
        if line["version"] == BASELINE:
            baseline[(line["workspace"], line["questionId"])] = line
    baseline_grades = {}
    for line in lines_of(f"{args.baseline}.grades.jsonl"):
        if line["version"] == BASELINE:
            baseline_grades[(line["workspace"], line["questionId"])] = line["verdict"] == "correct"
    picks = {(line["workspace"], line["questionId"]): line["chunkIds"] for line in lines_of(args.picks)}

    workspaces = sorted({workspace for workspace, _, _ in answers})
    questions, gold, flagged, index_rows = {}, {}, {}, []
    for name in workspaces:
        folder = os.path.join(args.workspaces, name)
        chunks = method.read_chunks(os.path.join(args.homes, name, "on", "db", "kuroko.db"))
        cassette = method.Cassette(os.path.join(args.cache, f"{name}-librarian-{method.NOTES_VERSION}.cassette.jsonl"))
        notes, unread = method.notes_of(chunks, cassette)
        settled = {c["id"] for place, c in enumerate(chunks) if notes.get(place) or c["unit_kind"] in method.ITEM_KINDS}
        with open(os.path.join(folder, "questions.json")) as f:
            for question in json.load(f):
                key = (name, question["id"])
                questions[key] = question
                gold[key] = gold_chunks(question, chunks)
                flagged[key] = bool(gold[key] & settled)
        index_rows.append(
            dict(
                workspace=name,
                chunks=len(chunks),
                read=len(notes),
                unreadable=unread,
                withNotes=sum(1 for statements in notes.values() if statements),
                settled=len(settled),
                notesUsd=round(cassette.cost(), 6),
            )
        )

    def cell_of(version, keys, graded, timed):
        """One version over some questions: how right, how often the gold chunk was shown, and how right with and without it."""
        asked = [key for key in keys if key in timed]
        correct = sum(1 for key in asked if graded.get(key) is True)
        by_workspace = defaultdict(lambda: [0, 0])
        for key in asked:
            by_workspace[key[0]][0] += int(graded.get(key) is True)
            by_workspace[key[0]][1] += 1
        made = dict(
            n=len(asked),
            correct=correct,
            accuracy=share(correct, len(asked)),
            wilson=wilson(correct, len(asked)),
            overWorkspaces=over_workspaces([tuple(cell) for cell in by_workspace.values()]),
            failed=sum(1 for key in asked if timed[key].get("error") is not None),
            meanInputTokens=float(np.mean([timed[key]["inputTokens"] for key in asked if timed[key].get("inputTokens")] or [0])),
            meanUsd=float(np.mean([timed[key]["costUsd"] for key in asked if timed[key].get("costUsd") is not None] or [0])),
            medianMs=float(np.median([timed[key]["ms"] for key in asked] or [0])),
            medianRetrievalMs=float(np.median([timed[key]["retrievalMs"] for key in asked] or [0])),
        )
        field = shown.get(version)
        if field is not None:
            known = [key for key in asked if gold[key] and key in field]
            seen = [key for key in known if gold[key] & set(field[key])]
            unseen = [key for key in known if not gold[key] & set(field[key])]
            made["reach"] = dict(
                known=len(known),
                shown=len(seen),
                share=share(len(seen), len(known)),
                correctWhenShown=sum(1 for key in seen if graded.get(key) is True),
                correctWhenNotShown=sum(1 for key in unseen if graded.get(key) is True),
                notShown=len(unseen),
                medianChunksShown=float(np.median([len(field[key]) for key in known] or [0])),
            )
        return made

    report = dict(versions={}, index=dict(workspaces=index_rows), kinds={}, bootstrap=dict(seed=BOOTSTRAP_SEED, resamples=BOOTSTRAP_RESAMPLES))
    primary = [key for key, question in questions.items() if question["labels"].get("primary") is True]
    primary_keys = set(primary)
    for version in EVIDENCE_OF:
        graded = {key[:2]: verdict for key, verdict in grades.items() if key[2] == version}
        timed = {key[:2]: line for key, line in answers.items() if key[2] == version}
        own = [key for key in primary if key in timed]
        if not own:
            continue
        report["versions"][version] = dict(primary=cell_of(version, own, graded, timed))
        # The best existing one-call version over the same questions.
        report["versions"][version]["baselineOnTheSame"] = cell_of(BASELINE, own, baseline_grades, baseline)
        rest = [key for key in timed if key not in primary_keys]
        by_asks = defaultdict(list)
        for key in rest:
            by_asks[(questions[key]["kind"], questions[key]["labels"].get("asks"))].append(key)
        report["kinds"][version] = [
            dict(kind=kind, asks=asks, own=cell_of(version, keys, graded, timed), baseline=cell_of(BASELINE, keys, baseline_grades, baseline))
            for (kind, asks), keys in sorted(by_asks.items(), key=lambda item: (item[0][0], str(item[0][1])))
        ]

    # What the index flagged of the primary questions' gold, and where its ranking put it.
    asked = [key for key in primary if (key[0], key[1], "decision-index") in answers]
    ranks = []
    for key in asked:
        places = [place for place, chunk_id in enumerate(picks.get(key, []), start=1) if chunk_id in gold[key]]
        ranks.append(places[0] if places else None)
    found = [rank for rank in ranks if rank is not None]
    report["index"]["primary"] = dict(
        questions=len(asked),
        goldKnown=sum(1 for key in asked if gold[key]),
        goldFlagged=sum(1 for key in asked if flagged[key]),
        goldAmongPicked=len(found),
        goldInFirst=dict((str(depth), sum(1 for rank in found if rank <= depth)) for depth in (1, 3, 5, 10, 20, 30, 50, 100)),
        medianRank=float(np.median(found)) if found else None,
    )
    with open(args.out, "w") as f:
        json.dump(report, f, indent=2)
        f.write("\n")

    def percent(value):
        return "  n/a" if value is None else f"{value * 100:5.1f}%"

    for version, made in report["versions"].items():
        for name, cell in (("primary", made["primary"]), (f"{BASELINE} on the same", made["baselineOnTheSame"])):
            interval = cell["overWorkspaces"] or dict(low=None, high=None)
            line = f"{version:15s} {name:22s} {cell['correct']:4d} of {cell['n']:4d} {percent(cell['accuracy'])} [{percent(interval['low'])}, {percent(interval['high'])}]"
            reach = cell.get("reach")
            if reach:
                line += f" | gold shown {reach['shown']} of {reach['known']} {percent(reach['share'])}, right {reach['correctWhenShown']} with it and {reach['correctWhenNotShown']} of {reach['notShown']} without"
            print(line)
    for version, rows in report["kinds"].items():
        for row in rows:
            print(f"{version:15s} {row['kind']:13s} {str(row['asks']):18s} {row['own']['correct']:3d} of {row['own']['n']:3d}   {BASELINE} {row['baseline']['correct']:3d} of {row['baseline']['n']:3d}")
    print("index:", json.dumps(report["index"]["primary"]))


if __name__ == "__main__":
    main()

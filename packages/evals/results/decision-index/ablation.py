"""Which part of the decision index brings the newest statement into the budget: a look made after the test, deciding nothing.

Ranks each primary question four ways from the vectors and the small model's replies the test run kept: by the chunks' own
vectors or with the sentences' vectors beside them, and with or without the chunks that settle something put first. Each ranking
is filled to the same budget of characters as the answers command fills it, and the share of questions whose gold chunk is among
the chunks shown is counted. No answer is made, so this says what each ranking would show, not how right its answers would be.
For every other kind of question it counts how often the ranking the test used shows the gold chunk, on every workspace.

The filling is checked first: for the ranking the test used, it must name the very chunks the answers command wrote down as shown.
It calls no model and needs no key.

usage: python3 ablation.py --workspaces <dir> --homes <dir> --cache <dir> --script <decision_index.py> --picks <file>
           --evidence <file> [--evidence <file> ...] --out <file.json>
"""
import argparse
import importlib.util
import json
import os
import re
import sqlite3
from collections import defaultdict

import numpy as np

from test_report import gold_chunks, lines_of, wilson

BUDGET = 12_000
MOST_PICKED = 100
MARKER = re.compile(r"<(?=\s*/?\s*evidence)", re.I)
# The four rankings: whether the sentences' vectors are searched beside the chunk's own, and whether settled chunks come first.
RANKINGS = {
    "chunk vectors": (False, False),
    "chunk vectors, settled first": (False, True),
    "chunk and sentence vectors": (True, False),
    "chunk and sentence vectors, settled first": (True, True),
}
USED = "chunk and sentence vectors, settled first"


def words_of(line):
    return re.sub(r"\s+", " ", line).strip()


def first_written_days(folder):
    """For each document, the day each of its lines first appeared in a stored version."""
    saves = []
    for name in sorted(os.listdir(folder)):
        if name.endswith(".jsonl") and not name.startswith("."):
            saves.extend(e for e in lines_of(os.path.join(folder, name)) if e.get("op") == "upsert" and e.get("kind") == "document")
    documents = {}
    for e in sorted(saves, key=lambda e: e["occurredAt"]):
        lines = documents.setdefault((e["source"], e["objectId"]), {})
        for line in map(words_of, e["payload"]["text"].split("\n")):
            if line and line not in lines:
                lines[line] = e["occurredAt"][:10]
    return documents


def harmless(text):
    return MARKER.sub("&lt;", text)


def written(chunk, days, label):
    """A chunk as the answer model is shown it: its head, then its text with a document's lines opened by their first day."""
    ids = chunk["objectIds"]
    known = days.get((chunk["source"], ids[0])) if len(ids) == 1 else None
    text = chunk["text"]
    if known:
        text = "\n".join(line if known.get(words_of(line)) is None else f"[first written {known[words_of(line)]}] {line}" for line in text.split("\n"))
    ts = chunk["ts"]
    return f"[{label}] source: {chunk['source']} | title: {harmless(chunk['title'])} | date: {ts[:10]} {ts[11:16]}\n{harmless(text.strip())}"


def length(text):
    """A text's length as the answers command counts it."""
    return len(text.encode("utf-16-le")) // 2


def within_budget(chunks, order, days):
    """The places of the chunks that fit the budget, in their order: one too long for what is left is passed over."""
    taken, left = [], BUDGET
    for place in order[:MOST_PICKED]:
        cost = length(written(chunks[place], days, f"E{len(taken) + 1}")) + 2
        if cost > left:
            continue
        taken.append(place)
        left -= cost
    return taken


def ranked(method, index, question, vector, sentences, settled_first):
    with np.errstate(all="ignore"):
        scores = index.chunk_vectors @ vector
        if sentences and index.lines:
            best = np.full(len(index.chunks), -2.0, dtype=np.float32)
            np.maximum.at(best, index.owner, index.line_vectors @ vector)
            scores = np.maximum(scores, best)
    order = [int(place) for place in np.argsort(-scores, kind="stable")]
    if settled_first:
        order = [place for place in order if index.settled[place]] + [place for place in order if not index.settled[place]]
    keys = {key.lower() for key in method.WRITTEN_KEY.findall(question)}
    if not keys:
        return order
    named = [place for place in order if any((method.tracker_key(o) or "").lower() in keys for o in index.chunks[place]["objectIds"])]
    taken = set(named)
    return named + [place for place in order if place not in taken]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workspaces", required=True)
    parser.add_argument("--homes", required=True)
    parser.add_argument("--cache", required=True)
    parser.add_argument("--script", required=True)
    parser.add_argument("--picks", required=True)
    parser.add_argument("--evidence", action="append", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    spec = importlib.util.spec_from_file_location("decision_index", args.script)
    method = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(method)
    # A reply or a vector the run did not keep would be asked for, and without a key that stops this look.
    os.environ.pop("OPENAI_API_KEY", None)

    picks = {(line["workspace"], line["questionId"]): line["chunkIds"] for line in lines_of(args.picks)}
    really_shown = {}
    for file in args.evidence:
        for line in lines_of(file):
            if "picked" in line:
                really_shown[(line["workspace"], line["questionId"])] = [one["chunkId"] for one in line["picked"]["shown"]]

    checked = dict(questions=0, sameChunks=0, samePicks=0)
    cells = {name: defaultdict(lambda: [0, 0]) for name in RANKINGS}
    ranks = {name: [] for name in RANKINGS}
    shown_counts = {name: [] for name in RANKINGS}
    others = defaultdict(lambda: [0, 0])
    workspaces = sorted(name for name in os.listdir(args.workspaces) if os.path.exists(os.path.join(args.workspaces, name, "questions.json")))
    for name in workspaces:
        folder = os.path.join(args.workspaces, name)
        db_file = os.path.join(args.homes, name, "on", "db", "kuroko.db")
        chunks = method.read_chunks(db_file)
        con = sqlite3.connect(f"file:{db_file}?mode=ro&immutable=1", uri=True)
        ts_of = dict(con.execute("select id, ts from chunk"))
        con.close()
        for chunk in chunks:
            chunk["ts"] = ts_of[chunk["id"]]
        base = os.path.join(args.cache, name)
        notes, _ = method.notes_of(chunks, method.Cassette(f"{base}-librarian-{method.NOTES_VERSION}.cassette.jsonl"))
        index = method.Index(chunks, notes, base)
        with open(os.path.join(folder, "questions.json")) as f:
            questions = json.load(f)
        vectors = method.Vectors(f"{base}-questions").get([q["question"] for q in questions])
        days = first_written_days(folder)
        for question, vector in zip(questions, vectors):
            key = (name, question["id"])
            used = ranked(method, index, question["question"], vector, True, True)
            # The filling is only as good as its agreement with what the answers command wrote down for the ranking the test used.
            if key in really_shown:
                checked["questions"] += 1
                checked["samePicks"] += int([chunks[place]["id"] for place in used[:MOST_PICKED]] == picks[key] and used == index.ranked(question["question"], vector))
                checked["sameChunks"] += int([chunks[place]["id"] for place in within_budget(chunks, used, days)] == really_shown[key])
            gold = gold_chunks(question, chunks)
            if question["labels"].get("primary") is not True:
                # A question nobody can answer has no gold chunk, so it is not counted.
                if gold:
                    cell = others[f"{question['kind']}, {question['labels'].get('asks')}"]
                    cell[0] += int(any(chunks[place]["id"] in gold for place in within_budget(chunks, used, days)))
                    cell[1] += 1
                continue
            for ranking, (sentences, settled_first) in RANKINGS.items():
                order = used if ranking == USED else ranked(method, index, question["question"], vector, sentences, settled_first)
                shown = within_budget(chunks, order, days)
                hit = int(any(chunks[place]["id"] in gold for place in shown))
                where = next((n for n, place in enumerate(order, start=1) if chunks[place]["id"] in gold), None)
                ranks[ranking].append(where)
                shown_counts[ranking].append(len(shown))
                labels = question["labels"]
                for cell in ("all", f"place={labels.get('lastChangePlace')}", f"wording={labels.get('lastChangeWording')}", f"first-ten={int(name[-4:]) <= 2010}"):
                    cells[ranking][cell][0] += hit
                    cells[ranking][cell][1] += 1

    report = dict(budget=BUDGET, mostPicked=MOST_PICKED, workspaces=len(workspaces), check=checked, rankings={})
    report["otherKinds"] = {cell: dict(shown=hit, n=n) for cell, (hit, n) in sorted(others.items())}
    for ranking in RANKINGS:
        found = [rank for rank in ranks[ranking] if rank is not None]
        report["rankings"][ranking] = dict(
            cells={cell: dict(shown=hit, n=n, share=hit / n, wilson=wilson(hit, n)) for cell, (hit, n) in sorted(cells[ranking].items())},
            medianRank=float(np.median(found)),
            goldInFirst={str(depth): sum(1 for rank in found if rank <= depth) for depth in (1, 5, 10, 30, 100)},
            medianChunksShown=float(np.median(shown_counts[ranking])),
        )
    with open(args.out, "w") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    print("check of the filling:", json.dumps(checked))
    order_of_cells = ["all", "first-ten=True", "place=chat", "place=meeting", "place=document", "wording=same", "wording=other", "wording=reference"]
    print(f"{'ranking':44s}" + "".join(f"{cell.split('=')[-1]:>10s}" for cell in order_of_cells) + "   median rank  shown")
    for ranking, made in report["rankings"].items():
        row = "".join(f"{made['cells'][cell]['share'] * 100:9.1f}%" for cell in order_of_cells)
        print(f"{ranking:44s}{row}   {made['medianRank']:11.0f}  {made['medianChunksShown']:5.0f}")
    print("questions:", {cell: report["rankings"][USED]["cells"][cell]["n"] for cell in order_of_cells})
    print("gold chunk shown for the other kinds of question:", json.dumps(report["otherKinds"]))


if __name__ == "__main__":
    main()

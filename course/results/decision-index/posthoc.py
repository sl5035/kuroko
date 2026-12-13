"""A look at the follow-up's answers made after its test, deciding nothing: why answers were wrong, and how the two scorers differ.

Counts the causes of each new system's wrong answers to the primary questions, sets the rule scorer beside the AI grader on the
deciding comparisons and the harm check, and says how the AI grader treats answers that hold the gold value on questions whose
decision has a line about a narrower case. The rule scorer's verdict on an answer is the AI grader's unless the analysis lists the
answer among those the two disagree on. It calls no model and needs no key.

usage: python3 posthoc.py --joined <answers file> --analysis <analysis.json> --answers <file> [--answers <file> ...]
           --workspaces <dir> --homes <dir> --picks <file> --cache <dir> --script <decision_index.py> --out <file.json> --rows <file.json>
"""
import argparse
import importlib.util
import json
import os
from collections import Counter

from test_report import EVIDENCE_OF, gold_chunks, lines_of

HARM_WORKSPACES = ("team-2001", "team-2002", "team-2003", "team-2004")
BESIDE = ("rag-wide", "rag-deep", "decision-index", "read-all", "wide-full", "same-layout", "timeline-full", "rag-lines")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--joined", required=True, help="every version's answers, with its grades file beside it")
    parser.add_argument("--analysis", required=True, help="the analysis of the joined file, with its disagreements file beside it")
    parser.add_argument("--answers", action="append", required=True, help="a file of the new answers, with its evidence file beside it")
    parser.add_argument("--workspaces", required=True)
    parser.add_argument("--homes", required=True)
    parser.add_argument("--picks", required=True)
    parser.add_argument("--cache", required=True)
    parser.add_argument("--script", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--rows", required=True, help="a file for one row for each new answer")
    args = parser.parse_args()

    spec = importlib.util.spec_from_file_location("decision_index", args.script)
    method = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(method)
    os.environ.pop("OPENAI_API_KEY", None)

    answers = {(line["workspace"], line["questionId"], line["version"]): line for line in lines_of(args.joined)}
    grades = {(line["workspace"], line["questionId"], line["version"]): line["verdict"] == "correct" for line in lines_of(f"{args.joined}.grades.jsonl")}
    disagreements = f"{args.analysis[: -len('.json')]}.disagreements.jsonl"
    by_rule = {(line["workspace"], line["questionId"], line["version"]): line["rule"] == "correct" for line in lines_of(disagreements)}
    shown = {}
    for file in args.answers:
        for line in lines_of(f"{file}.evidence.jsonl"):
            for version, field in EVIDENCE_OF.items():
                if field in line:
                    shown[(line["workspace"], line["questionId"], version)] = {one["chunkId"] for one in line[field]["shown"]}
    picks = {(line["workspace"], line["questionId"]): line["chunkIds"] for line in lines_of(args.picks)}

    def grader(key):
        """Whether the AI grader calls an answer correct: a failed answer is wrong, and None says there is no answer."""
        if key not in answers:
            return None
        return answers[key].get("error") is None and grades.get(key, False)

    def rule(key):
        verdict = grader(key)
        return verdict if verdict is None else by_rule.get(key, verdict)

    questions, rows = {}, []
    for name in sorted(os.listdir(args.workspaces)):
        folder = os.path.join(args.workspaces, name)
        if not os.path.exists(os.path.join(folder, "questions.json")):
            continue
        chunks = method.read_chunks(os.path.join(args.homes, name, "on", "db", "kuroko.db"))
        notes, _ = method.notes_of(chunks, method.Cassette(os.path.join(args.cache, f"{name}-librarian-{method.NOTES_VERSION}.cassette.jsonl")))
        settled = {c["id"] for place, c in enumerate(chunks) if notes.get(place) or c["unit_kind"] in method.ITEM_KINDS}
        with open(os.path.join(folder, "questions.json")) as f:
            for question in json.load(f):
                questions[(name, question["id"])] = question
                gold = gold_chunks(question, chunks)
                rank = next((n for n, chunk_id in enumerate(picks.get((name, question["id"]), []), start=1) if chunk_id in gold), None)
                for version in EVIDENCE_OF:
                    key = (name, question["id"], version)
                    if key not in answers:
                        continue
                    labels = question["labels"]
                    rows.append(
                        dict(
                            workspace=name,
                            id=question["id"],
                            version=version,
                            kind=question["kind"],
                            asks=labels.get("asks"),
                            primary=labels.get("primary") is True,
                            lookAlike=labels.get("lookAlike"),
                            wording=labels.get("lastChangeWording"),
                            place=labels.get("lastChangePlace"),
                            grader=grader(key),
                            rule=rule(key),
                            goldShown=bool(gold & shown.get(key, set())) if gold else None,
                            flagged=bool(gold & settled) if gold else None,
                            rank=rank,
                            gold=question["answer"],
                            previous=question.get("previous"),
                            earlier=question.get("earlier"),
                            said=answers[key]["answer"],
                            notRecorded=answers[key].get("notRecorded"),
                        )
                    )

    def cause(row):
        """Why a wrong answer to a primary question was wrong, as far as the files say."""
        of_index = row["version"] == "decision-index"
        if row["goldShown"] is False:
            if not of_index:
                return "not shown"
            if not row["flagged"]:
                return "not shown: the reading did not flag the chunk"
            return "not shown: flagged, past the first 100" if row["rank"] is None else "not shown: flagged, past the budget"
        if row["rule"]:
            return "shown: the rule scorer accepts the answer"
        if row["notRecorded"]:
            return "shown: said it is not recorded"
        before = [row["previous"], *(row["earlier"] or [])]
        return "shown: gave a replaced value" if any(value and str(value).lower() in (row["said"] or "").lower() for value in before) else "shown: gave another value"

    report = dict(causes={}, notShown={})
    for version in EVIDENCE_OF:
        own = [row for row in rows if row["version"] == version and row["primary"]]
        wrong = [row for row in own if not row["grader"]]
        unseen = [row for row in own if row["goldShown"] is False]
        report["causes"][version] = dict(questions=len(own), wrong=len(wrong), causes=dict(sorted(Counter(cause(row) for row in wrong).items())))
        report["notShown"][version] = dict(
            questions=len(unseen),
            byPlace=dict(Counter(str(row["place"]) for row in unseen)),
            byWording=dict(Counter(str(row["wording"]) for row in unseen)),
            flagged=sum(1 for row in unseen if row["flagged"]),
        )

    def paired(scorer, first, second, keys):
        both = [key for key in keys if scorer((*key, first)) is not None and scorer((*key, second)) is not None]
        return dict(
            n=len(both),
            first=sum(1 for key in both if scorer((*key, first))),
            second=sum(1 for key in both if scorer((*key, second))),
            firstOnly=sum(1 for key in both if scorer((*key, first)) and not scorer((*key, second))),
            secondOnly=sum(1 for key in both if not scorer((*key, first)) and scorer((*key, second))),
        )

    primary = [key for key, question in questions.items() if question["labels"].get("primary") is True]
    harm = [key for key, question in questions.items() if key[0] in HARM_WORKSPACES and question["kind"] not in ("changed", "history")]
    report["scorers"] = {
        name: dict(grader=paired(grader, first, second, keys), rule=paired(rule, first, second, keys))
        for name, first, second, keys in (
            ("decision-index against rag-wide, primary", "decision-index", "rag-wide", primary),
            ("decision-index against rag-deep, primary", "decision-index", "rag-deep", primary),
            ("decision-index against rag-wide, unchanged and unanswerable", "decision-index", "rag-wide", harm),
        )
    }
    report["harmDiscordant"] = [
        dict(
            workspace=key[0],
            id=key[1],
            asks=questions[key]["labels"].get("asks"),
            lookAlike=questions[key]["labels"].get("lookAlike"),
            gold=questions[key]["answer"],
            grader={version: grader((*key, version)) for version in ("decision-index", "rag-wide")},
            rule={version: rule((*key, version)) for version in ("decision-index", "rag-wide")},
        )
        for key in harm
        if grader((*key, "decision-index")) != grader((*key, "rag-wide")) or not grader((*key, "decision-index"))
    ]

    # Answers that hold the gold value where the decision has a line about a narrower case: the rule scorer accepts them all.
    narrower = [key for key, question in questions.items() if question["labels"].get("lookAlike") == "narrower" and question["labels"].get("asks") == "value-now"]
    report["narrower"] = {}
    for version in BESIDE:
        held = [key for key in narrower if rule((*key, version))]
        report["narrower"][version] = dict(
            questions=sum(1 for key in narrower if (*key, version) in answers),
            ruleAccepts=len(held),
            graderRejectsOfThose=sum(1 for key in held if not grader((*key, version))),
        )
    others = [key for key, question in questions.items() if question["labels"].get("lookAlike") != "narrower" and question["labels"].get("asks") == "value-now"]
    report["notNarrower"] = {}
    for version in BESIDE:
        held = [key for key in others if rule((*key, version))]
        report["notNarrower"][version] = dict(ruleAccepts=len(held), graderRejectsOfThose=sum(1 for key in held if not grader((*key, version))))

    # What reading the whole workspace did on the questions the index got wrong.
    wrong = [row for row in rows if row["version"] == "decision-index" and row["primary"] and not row["grader"]]
    misread = [row for row in wrong if row["goldShown"] and not row["rule"]]

    def beside(some, version):
        verdicts = [grader((row["workspace"], row["id"], version)) for row in some]
        return dict(answered=sum(1 for verdict in verdicts if verdict is not None), right=sum(1 for verdict in verdicts if verdict))

    report["indexWrong"] = dict(n=len(wrong), readAll=beside(wrong, "read-all"), ragWide=beside(wrong, "rag-wide"))
    report["indexWrongThoughShown"] = dict(n=len(misread), readAll=beside(misread, "read-all"), ragWide=beside(misread, "rag-wide"))

    with open(args.out, "w") as f:
        json.dump(report, f, indent=2)
        f.write("\n")
    with open(args.rows, "w") as f:
        json.dump(rows, f, indent=1)
        f.write("\n")
    print(json.dumps({key: value for key, value in report.items() if key != "harmDiscordant"}, indent=1))
    for row in report["harmDiscordant"]:
        print(row["workspace"], row["id"], row["asks"], row["lookAlike"], "grader", row["grader"], "rule", row["rule"])


if __name__ == "__main__":
    main()

"""Write the report's examples from the fresh comparison: real questions, what the sources said, and each system's answer and grade.

usage: examples.py gather --result <course/results/fresh-comparison> --workspaces <dir> --homes <dir>
       examples.py write --result <course/results/fresh-comparison> --out <dir>

`gather` reads the made-up workspaces and data folders the run used, which the generator and `prepare` make again, and keeps what
the examples quote in <result>/examples.json: each question with its gold answer, the source lines that stated its values, the note
the index's model wrote for one chunk, and the three prompts word for word as they stood at the harness's commit. It checks each
prompt against the hash the run recorded, and the note against the key of the kept reply. `write` reads only kept files and writes
<out>/examples.tex: a macro for each prompt and each example. Calls no model.
"""
import argparse
import ast
import gzip
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys

from fresh import VERSIONS, name

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
NOTES_SCRIPT = os.path.join(ROOT, "course", "results", "decision-index", "decision_index.py")

# The examples, each a finding of the report: which question, which source lines to quote, and what else to keep of it.
EXAMPLES = [
    {
        "macro": "Reference",
        "workspace": "team-4002",
        "question": "metrics-and-logs-move-now-sampling-rate-of-traces",
        "sources": [("document", "document:metrics-and-logs-move-design", "of traces in full"), ("thread", "message:C04/1786623900.000000")],
        "note": "OK, 50% then.",
    },
    {
        "macro": "Resaved",
        "workspace": "team-4002",
        "question": "signup-redesign-now-length-of-the-trial",
        "sources": [("document", "document:signup-redesign-design-notes", "The trial runs for"), ("message", "message:C01/1786537980.000000")],
    },
    {
        "macro": "Record",
        "workspace": "team-4001",
        "question": "build-acceleration-now-time-limit-of-a-build",
        "sources": [("thread", "message:C04/1790338740.000000"), ("document", "document:build-acceleration-plan", "Anything still compiling")],
        "record": "A build is killed after running for 90 minutes",
    },
    {
        "macro": "Tracker",
        "workspace": "team-4001",
        "question": "localization-rollout-owner-before-LANG-130",
        "sources": [("tracker", "issue:LANG-130", "assignee")],
    },
    {
        "macro": "Nowhere",
        "workspace": "team-4001",
        "question": "localization-rollout-nowhere-headcount",
        "sources": [],
    },
]
# Why a wrong answer to a primary question was wrong, in the words of the report's table of causes.
CAUSES = {
    "not shown": "newest statement not shown",
    "not among the hits": "newest statement not among its hits",
    "old value": "gave the replaced value",
    "not recorded": "said not recorded",
}
# A straight double quote stays straight: the prompts are quoted character for character.
SPECIAL = {'"': "\\textquotedbl{}", "\\": "\\textbackslash{}", "&": "\\&", "%": "\\%", "$": "\\$", "#": "\\#", "_": "\\_", "{": "\\{", "}": "\\}", "~": "\\textasciitilde{}", "^": "\\textasciicircum{}"}


def tex(text):
    """Text from a source, a model or a prompt as LaTeX prints it, every character as it is."""
    return "".join(SPECIAL.get(character, character) for character in text)


def when(iso):
    """A stored time as the examples give it, in the workspace's own time zone, UTC: 2026-08-13 12:25."""
    return f"{iso[:10]} {iso[11:16]}"


def rows(path):
    with gzip.open(path, "rt") as f:
        for line in f:
            yield json.loads(line)


# --- gather -------------------------------------------------------------------------------------------------------------


def at_commit(commit, path):
    return subprocess.run(["git", "show", f"{commit}:{path}"], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def checked(text, recorded, what):
    digest = hashlib.sha256(text.encode()).hexdigest()
    if not digest.startswith(recorded):
        sys.exit(f"{what}: sha256 {digest[:16]} is not the {recorded} the run recorded")
    return text


def literals(block):
    """The strings of a TypeScript array of string literals, each of which may be several literals joined with +."""
    strings, current = [], ""
    for token in re.findall(r'"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'|,', block):
        if token == ",":
            strings.append(current)
            current = ""
        else:
            current += json.loads(token) if token[0] == '"' else token[1:-1].replace("\\'", "'")
    return strings + ([current] if current else [])


def prompts(freeze, summary):
    commit = freeze["code"]["harness"]["commit"]
    recorded = re.search(r"answerLaterVersionsText ([0-9a-f]+)", freeze["models"]["instructions"]).group(1)
    answer = re.search(r"EVERY_KIND_INSTRUCTIONS = `([^`]*)`", at_commit(commit, "packages/evals/src/answers/prompt.ts")).group(1)
    judge = re.search(r"\nconst INSTRUCTIONS = \[(.*?)\]\.join\(\"\\n\\n\"\)", at_commit(commit, "packages/evals/src/scoring/grade.ts"), re.S)
    notes = notes_constants()["INSTRUCTIONS"]
    return {
        "answer": checked(answer, recorded, "the answer instructions"),
        "judge": "\n\n".join(literals(judge.group(1))),
        "notes": checked(notes, summary["instructionsHash"], "the notes' instructions"),
    }


def notes_constants():
    """The literal constants of the script that wrote the index's notes, read without running it."""
    with open(NOTES_SCRIPT) as f:
        tree = ast.parse(f.read())
    found = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            try:
                found[node.targets[0].id] = ast.literal_eval(node.value)
            except ValueError:
                pass
    return found


def events_of(folder):
    events = []
    for source in ("slack", "docs", "meetings", "linear", "github"):
        path = os.path.join(folder, f"{source}.jsonl")
        if os.path.exists(path):
            with open(path) as f:
                events += [json.loads(line) for line in f if line.strip()]
    return events


def source_lines(events, spec):
    """The lines one source gave, each with when, where and who: a document's line, a message, a thread, or a tracker field's changes."""
    kind, object_id = spec[0], spec[1]
    versions = [event for event in events if event["objectId"] == object_id]
    if kind == "document":
        needle = spec[2]
        line = next(line for line in versions[-1]["payload"]["text"].split("\n") if needle in line)
        first = next(version for version in versions if line in version["payload"]["text"].split("\n"))
        title = versions[-1]["payload"]["title"]
        return [dict(when=first["sourceVersion"][:10], where=f"document \u201c{title}\u201d", who=None, text=line, saved=versions[-1]["sourceVersion"][:10])]
    if kind == "tracker":
        payload = versions[-1]["payload"]
        changes = [change for change in payload["changes"] if change["field"] == spec[2]]
        where = f"{payload['key']} {payload['title']}"
        return [dict(when=change["at"][:10], where=where, who=None, text=f"{spec[2]}: {change['from']} \u2192 {change['to']}", saved=None) for change in changes]
    thread = [object_id] if kind == "message" else [object_id] + [e["objectId"] for e in events if e["payload"].get("parentId") == object_id]
    said = sorted((event for event in events if event["objectId"] in thread), key=lambda event: event["sourceVersion"])
    return [dict(when=when(e["sourceVersion"]), where=f"#{e['payload']['containerName']}", who=e["payload"]["authorName"], text=e["payload"]["text"], saved=None) for e in said]


def note_of(home, workspace, needle, result):
    """The chunk of the data folder that holds the line, as the index's model read it, and its kept reply, matched by the request's key."""
    constants = notes_constants()
    kept = {row["key"]: row for row in rows(os.path.join(result, "replies", f"{workspace}-librarian-{constants['NOTES_VERSION']}.cassette.jsonl.gz"))}
    con = sqlite3.connect(f"file:{os.path.join(home, workspace, 'on', 'db', 'kuroko.db')}?mode=ro&immutable=1", uri=True)
    chunks = con.execute("select title, text from chunk where unit_kind in ('thread', 'window', 'meeting', 'document') and instr(text, ?) > 0", (needle,)).fetchall()
    con.close()
    for title, text in chunks:
        excerpt = f"{title}\n{text}"
        for tokens in (constants["FIRST_OUTPUT_TOKENS"], constants["LONG_OUTPUT_TOKENS"]):
            body = {
                "model": constants["NOTES_MODEL"],
                "input": [{"role": "developer", "content": constants["INSTRUCTIONS"]}, {"role": "user", "content": excerpt}],
                "reasoning": {"effort": constants["NOTES_EFFORT"]},
                "max_output_tokens": tokens,
                "text": {"format": {"type": "json_schema", "name": "indexed_excerpt", "schema": constants["SCHEMA"], "strict": True}},
                "store": False,
            }
            key = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
            if key in kept:
                return dict(excerpt=excerpt, reply=json.loads(kept[key]["text"]), key=key)
    sys.exit(f"{workspace}: no kept reply is for a chunk that holds {needle!r}")


def gather(args):
    with open(os.path.join(args.result, "freeze.json")) as f:
        freeze = json.load(f)
    with open(os.path.join(args.result, "picks.summary.json")) as f:
        summary = json.load(f)
    examples = []
    for example in EXAMPLES:
        folder = os.path.join(args.workspaces, example["workspace"])
        with open(os.path.join(folder, "questions.json")) as f:
            question = next(q for q in json.load(f) if q["id"] == example["question"])
        events = events_of(folder)
        kept = dict(
            macro=example["macro"],
            workspace=example["workspace"],
            questionId=question["id"],
            question=question["question"],
            gold=question["answer"],
            previous=question["previous"],
            earlier=question["earlier"],
            sources=[line for spec in example["sources"] for line in source_lines(events, spec)],
        )
        if "note" in example:
            kept["note"] = note_of(args.homes, example["workspace"], example["note"], args.result)
        if "record" in example:
            kept["record"] = example["record"]
        examples.append(kept)
    with open(os.path.join(args.result, "examples.json"), "w") as f:
        json.dump(dict(prompts=prompts(freeze, summary), examples=examples), f, indent=1, ensure_ascii=False)
        f.write("\n")


# --- write --------------------------------------------------------------------------------------------------------------


def prompt_tex(text):
    """A prompt's text as it reads: its paragraphs as paragraphs, its lines as lines and its dashed lines as a list."""
    out = []
    for paragraph in text.split("\n\n"):
        lines = paragraph.split("\n")
        items = [line[2:] for line in lines if line.startswith("- ")]
        plain = [line for line in lines if not line.startswith("- ")]
        if plain:
            out.append("\\newline\n".join(tex(line) for line in plain))
        if items:
            out.append("\\begin{itemize}\n" + "\n".join(f"\\item {tex(item)}" for item in items) + "\n\\end{itemize}")
    return "\\begin{quote}\\small\\setlength{\\parskip}{0.5em}\n" + "\n\n".join(out) + "\n\\end{quote}"


def gold_text(example):
    if example["gold"] is None:
        return "Not in the sources: the right answer is that it is not recorded."
    return tex(example["gold"]) + (f", which replaced {tex(example['previous'])}" if example["previous"] else "")


def source_row(line):
    if line["saved"]:
        head = f"{line['when']}, {tex(line['where'])}, the line first written that day, the document saved last on {line['saved']}"
    else:
        head = ", ".join(part for part in (line["when"], tex(line["where"]), tex(line["who"]) if line["who"] else None) if part)
    return f" & {head}: \u201c{tex(line['text'])}\u201d \\\\"


def verdict_text(answer, verdict, cause):
    if verdict == "correct":
        return "Correct"
    why = CAUSES.get(cause) or ("said not recorded" if answer["notRecorded"] else None)
    return f"Wrong: {why}" if why else "Wrong"


def example_tex(example, answers, grades, causes):
    key = (example["workspace"], example["questionId"])
    lines = [
        "\\par\\noindent\\begin{minipage}{\\textwidth}",
        "\\begin{tabularx}{\\textwidth}{@{}p{0.16\\textwidth}L@{}}",
        "\\toprule",
        f"Question & {tex(example['question'])} \\\\",
        f"Gold answer & {gold_text(example)} \\\\",
    ]
    for place, line in enumerate(example["sources"]):
        lines.append(("Sources" if place == 0 else "") + source_row(line))
    if not example["sources"]:
        lines.append("Sources & None of the workspace's texts states it. \\\\")
    lines += ["\\bottomrule", "\\end{tabularx}", "", "\\smallskip\\noindent", "\\begin{tabularx}{\\textwidth}{@{}p{0.16\\textwidth}L>{\\raggedright\\arraybackslash}p{0.36\\textwidth}@{}}"]
    lines += ["\\toprule", "System & Answer & Judge \\\\", "\\midrule"]
    for version in VERSIONS:
        answer = answers[(*key, version)]
        said = "\\emph{Not recorded.}" if answer["notRecorded"] else tex(answer["answer"])
        lines.append(f"\\sys{{{name(version)}}} & {said} & {verdict_text(answer, grades[(*key, version)], causes.get((*key, version)))} \\\\")
    lines += ["\\bottomrule", "\\end{tabularx}", "\\end{minipage}\\par"]
    return "\n".join(lines)


def note_tex(note):
    excerpt = "\\newline\n".join(tex(line) for line in note["excerpt"].split("\n"))
    statements = "\n".join(f"\\item Says: \u201c{tex(s['says'])}\u201d Answers: \u201c{tex(s['answers'])}\u201d" for s in note["reply"]["statements"])
    return f"\\begin{{quote}}\\small\n{excerpt}\n\\end{{quote}}\n\\noindent The model's reply, as kept:\n\\begin{{itemize}}\n{statements}\n\\end{{itemize}}"


def record_tex(example, evidence):
    pack = next(pack for pack in evidence[(example["workspace"], example["questionId"])]["packs"] if "timeline-full" in pack["versions"])
    text = next(e["text"] for e in pack["excerpts"] if e["kind"] == "topic_record" and example["record"] in e["text"])
    return "\\begin{quote}\\small\n" + "\\newline\n".join(tex(line) for line in text.split("\n")) + "\n\\end{quote}"


def write(args):
    with open(os.path.join(args.result, "examples.json")) as f:
        kept = json.load(f)
    wanted = {(e["workspace"], e["questionId"]) for e in kept["examples"]}
    answers = {(r["workspace"], r["questionId"], r["version"]): r for r in rows(os.path.join(args.result, "fresh.jsonl.gz")) if (r["workspace"], r["questionId"]) in wanted}
    grades = {(r["workspace"], r["questionId"], r["version"]): r["verdict"] for r in rows(os.path.join(args.result, "fresh.jsonl.grades.jsonl.gz")) if (r["workspace"], r["questionId"]) in wanted}
    evidence = {(r["workspace"], r["questionId"]): r for r in rows(os.path.join(args.result, "fresh.jsonl.evidence.jsonl.gz")) if (r["workspace"], r["questionId"]) in wanted}
    with open(os.path.join(args.result, "causes-fresh.json")) as f:
        causes = {(r["workspace"], r["questionId"], r["version"]): r["cause"] for r in json.load(f)["wrong"]}
    macros = [f"\\newcommand{{\\ExamplePrompt{part.capitalize()}}}{{%\n{prompt_tex(kept['prompts'][part])}}}" for part in ("answer", "judge", "notes")]
    for example in kept["examples"]:
        macros.append(f"\\newcommand{{\\Example{example['macro']}}}{{%\n{example_tex(example, answers, grades, causes)}}}")
        if "note" in example:
            macros.append(f"\\newcommand{{\\Example{example['macro']}Note}}{{%\n{note_tex(example['note'])}}}")
        if "record" in example:
            macros.append(f"\\newcommand{{\\Example{example['macro']}Shown}}{{%\n{record_tex(example, evidence)}}}")
    with open(os.path.join(args.out, "examples.tex"), "w") as f:
        f.write("% Written by examples.py from the fresh comparison's kept files. Do not edit by hand.\n")
        f.write("\n".join(macros) + "\n")


def main():
    parser = argparse.ArgumentParser()
    steps = parser.add_subparsers(dest="step", required=True)
    gathering = steps.add_parser("gather")
    gathering.add_argument("--result", required=True)
    gathering.add_argument("--workspaces", required=True, help="the folder of the generated workspaces, team-4001 and on")
    gathering.add_argument("--homes", required=True, help="the folder of the data folders prepare made")
    writing = steps.add_parser("write")
    writing.add_argument("--result", required=True)
    writing.add_argument("--out", required=True)
    args = parser.parse_args()
    gather(args) if args.step == "gather" else write(args)


if __name__ == "__main__":
    main()

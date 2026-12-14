"""Sort every wrong answer to a primary question by its cause, from the run's own files, so that no count is typed by hand.

usage: causes.py <answers file> --workspace <dir> [--workspace <dir> ...] --versions <a,b,...> --out <prefix>

Writes <prefix>.json, the count of each cause for each version and every wrong answer with its cause, and <prefix>.tex, the
table float the report puts in place with \\input. Reads only, calls no model.

An answer is wrong when the AI grader's last grade of it is incorrect, or when it failed with an error. Its cause is the first
that fits:
  error              the answer failed; counted apart from the rest
  not shown          the newest statement of the gold answer was not among what the version was shown, which for
                     decision-index and rag-deep is the chunks they fitted into their budget
  not among the hits the same, for a version also shown text built from more than the hits, which these files do not hold:
                     the records of the core's reading, or the statements code picks from the wider search
  not recorded       the version said nothing is recorded
  old value          the answer holds a value the gold answer replaced, as the repository's rule scorer reads it
  other              anything else
"""
import argparse
import calendar
import json
import os
import re
import sys
import unicodedata

# What each version is shown besides the 8 hits every version shares, as packages/evals/src/answers/line.ts and shown.ts say.
WIDE = {"rag-wide", "rag-wide-small", "wide-full"}
EVERYTHING = {"read-all", "read-all-small"}
RECORDS = {
    "timeline-built",
    "timeline-full",
    "full-no-spoken",
    "full-no-marks",
    "full-no-linking",
    "timeline-built-small",
    "timeline-full-small",
    "wide-full",
}
STATEMENTS = {"same-layout", "same-layout-small"}
# These are shown the chunks their own ranking fits into the budget, which the evidence line keeps under the key named.
FILLED = {"decision-index": "picked", "rag-deep": "deep"}
# These answer on the home that does not link by meaning, whose hits the evidence file keeps apart where they differ.
OFF_HOME = {"timeline-built", "full-no-linking", "timeline-built-small"}
# Every stream a workspace folder may hold, as packages/evals/src/workspaces/emit.ts names them.
STREAM_FILES = ["slack.jsonl", "linear.jsonl", "github.jsonl", "docs.jsonl", "meetings.jsonl"]
FAST_NAMES = {"rag-new": "rag", "rag-history-new": "rag-history"}
ROWS = [
    ("Not shown", ("not shown", "not among the hits")),
    ("Old value", ("old value",)),
    ("Not recorded", ("not recorded",)),
    ("Other", ("other",)),
    ("Failed", ("error",)),
]
CAUSES = [cause for _, causes in ROWS for cause in causes]
KINDS = {"changed", "history", "unchanged", "unanswerable"}


def fail(message):
    sys.exit(f"causes.py: {message}")


def read_lines(path):
    """The JSON objects of a JSON-lines file, blank lines skipped, each with where it was read for messages."""
    with open(path, encoding="utf-8") as file:
        for number, line in enumerate(file, 1):
            if line.strip():
                try:
                    yield json.loads(line), f"line {number} of {path}"
                except json.JSONDecodeError as err:
                    fail(f"line {number} of {path} is not JSON: {err}")


def need(obj, key, kinds, where):
    if not isinstance(obj, dict) or key not in obj or not isinstance(obj[key], kinds):
        fail(f"{where}: {key} is missing or not {' or '.join(kind.__name__ for kind in kinds)}")
    return obj[key]


def objects(items, where):
    """The (source, objectId) pairs of a list of {source, objectId} or {source, objectIds} entries."""
    found = []
    for item in items:
        source = need(item, "source", (str,), where)
        ids = need(item, "objectIds", (list,), where) if "objectIds" in item else [need(item, "objectId", (str,), where)]
        if not all(isinstance(objectId, str) for objectId in ids):
            fail(f"{where}: an objectId is not text")
        found += [(source, objectId) for objectId in ids]
    return found


# --- When each object last changed: readObjectTimes in packages/evals/src/analysis/inputs.ts. ---

ISO = re.compile(r"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})", re.ASCII)


def ms_of(text, where):
    """Milliseconds since the epoch, as Date.parse reads a time with its offset."""
    found = ISO.fullmatch(text) if isinstance(text, str) else None
    if found is None:
        fail(f"{where}: occurredAt {text!r} is not a time with an offset")
    year, month, day, hour, minute, second = (int(part) for part in found.groups()[:6])
    millis = int(((found.group(7) or "") + "000")[:3])
    zone = found.group(8)
    offset = 0 if zone == "Z" else (1 if zone[0] == "+" else -1) * (int(zone[1:3]) * 60 + int(zone[4:6]))
    return calendar.timegm((year, month, day, hour, minute, second)) * 1000 + millis - offset * 60_000


def read_workspace(directory):
    """The workspace's name, its questions by id, and when each of its objects last changed by (name, source, objectId)."""
    with open(os.path.join(directory, "workspace.json"), encoding="utf-8") as file:
        name = need(json.load(file), "name", (str,), f"{directory}/workspace.json")
    path = os.path.join(directory, "questions.json")
    with open(path, encoding="utf-8") as file:
        listed = json.load(file)
    if not isinstance(listed, list):
        fail(f"{path} is not a list")
    questions = {}
    for index, question in enumerate(listed):
        where = f"question {index} of {path}"
        if need(question, "kind", (str,), where) not in KINDS:
            fail(f"{where}: kind {question['kind']!r} is unknown")
        for key in ("answer", "previous"):
            need(question, key, (str, type(None)), where)
        earlier = question.get("earlier", [])
        if not isinstance(earlier, list) or not all(isinstance(value, str) for value in earlier):
            fail(f"{where}: earlier is not a list of text")
        labels = question.get("labels", {})
        if not isinstance(labels, dict):
            fail(f"{where}: labels is not an object")
        questions[need(question, "id", (str,), where)] = {
            **question,
            "earlier": earlier,
            "labels": labels,
            "evidence": objects(need(question, "evidence", (list,), where), where),
        }
    times = {}
    for stream in STREAM_FILES:
        path = os.path.join(directory, stream)
        if not os.path.exists(path):
            continue
        for event, where in read_lines(path):
            key = (name, need(event, "source", (str,), where), need(event, "objectId", (str,), where))
            times[key] = max(times.get(key, -float("inf")), ms_of(event.get("occurredAt"), where))
    return name, questions, times


def newest_shown(workspace, evidence, shown, times):
    """
    newestShown in packages/evals/src/analysis/inputs.ts: whether the evidence object that changed last, any of several that changed
    at that moment, is among the shown objects. None where nothing was shown for the question or no evidence object has a time.
    """
    dated = [(obj, times[(workspace, *obj)]) for obj in evidence if (workspace, *obj) in times]
    if shown is None or not dated:
        return None
    newest = max(time for _, time in dated)
    return any(time == newest and obj in shown for obj, time in dated)


# --- The rule scorer: verdictOf and holdsValue in packages/evals/src/scoring/verdict.ts, with JavaScript's regular expressions. ---


def unicode_classes():
    """The ranges of Unicode's letters, numbers and marks for a character class, as \\p{L}, \\p{N} and \\p{M}: re has no \\p."""
    found = {"L": [], "N": [], "M": []}
    for code in range(sys.maxunicode + 1):
        ranges = found.get(unicodedata.category(chr(code))[0])
        if ranges is None:
            continue
        if ranges and ranges[-1][1] == code - 1:
            ranges[-1][1] = code
        else:
            ranges.append([code, code])
    return {key: "".join(f"\\U{a:08x}" if a == b else f"\\U{a:08x}-\\U{b:08x}" for a, b in ranges) for key, ranges in found.items()}


UNICODE = unicode_classes()
MONTH_NAMES = [
    ["january", "jan"],
    ["february", "feb"],
    ["march", "mar"],
    ["april", "apr"],
    ["may"],
    ["june", "jun"],
    ["july", "jul"],
    ["august", "aug"],
    ["september", "sept", "sep"],
    ["october", "oct"],
    ["november", "nov"],
    ["december", "dec"],
]
# JavaScript's \s, which matches these whatever the flags; with re.ASCII, as JavaScript without its u flag, \b and \d are ASCII.
SPACES = r"\t\n\v\f\r    -     　﻿"
SPACE = f"[{SPACES}]"
MONTH = f"({'|'.join(name for names in MONTH_NAMES for name in names)})"
ORDINAL = "(?:st|nd|rd|th)?"
BETWEEN = f"[{SPACES}-]+"
YEAR_AFTER = f"(?:,?{BETWEEN}(\\d{{4}})\\b)?"
GOLD_DAY = re.compile(r"(\d{4})-(\d{2})-(\d{2})", re.ASCII)
DASHES = re.compile("[‐-―−]")
CENTURY = 2000


def month_of(written):
    name = (written or "").lower()
    return next((index + 1 for index, names in enumerate(MONTH_NAMES) if name in names), 0)


def year_of(written):
    if written is None:
        return None
    return CENTURY + int(written) if len(written) == 2 else int(written)


def month_and_day(first, second, year):
    month_first = int(first) <= 12
    return (year, int(first if month_first else second), int(second if month_first else first))


# Each form is (pattern, read), read giving (year or None, month, day).
DAY_FORMS = [
    (
        re.compile(r"(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)", re.ASCII),
        lambda m: (int(m.group(1)), int(m.group(2)), int(m.group(3))),
    ),
    (
        re.compile(f"\\b{MONTH}\\.?{BETWEEN}(?:the{SPACE}+)?(\\d{{1,2}}){ORDINAL}\\b{YEAR_AFTER}", re.ASCII | re.IGNORECASE),
        lambda m: (year_of(m.group(3)), month_of(m.group(1)), int(m.group(2))),
    ),
    (
        re.compile(f"\\b(\\d{{1,2}}){ORDINAL}(?:{SPACE}+of)?{BETWEEN}{MONTH}\\b\\.?{YEAR_AFTER}", re.ASCII | re.IGNORECASE),
        lambda m: (year_of(m.group(3)), month_of(m.group(2)), int(m.group(1))),
    ),
    (
        re.compile(r"(?<![\d/-])(\d{1,2})([/-])(\d{1,2})\2(\d{4}|\d{2})(?![\d/-])", re.ASCII),
        lambda m: month_and_day(m.group(1), m.group(3), year_of(m.group(4))),
    ),
]
MONTH_AND_DAY = (re.compile(r"(?<![\d/.-])(\d{1,2})/(\d{1,2})(?![\d/])", re.ASCII), lambda m: month_and_day(m.group(1), m.group(2), None))
SMALL_NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split()
WORD = re.compile(f"[{UNICODE['L']}]+-[{UNICODE['N']}]+|[{UNICODE['N']}]+(?:\\.[{UNICODE['N']}]+)+|[{UNICODE['L']}{UNICODE['N']}]+")
NUMBER = re.compile(r"\d+(?:\.\d+)*", re.ASCII)
THOUSANDS = re.compile(r"(?<=\d),(?=\d{3}(?!\d))", re.ASCII)
ACCENTS = re.compile(f"[{UNICODE['M']}]")


def named_days(text):
    plain = DASHES.sub("-", text)
    return [read(found) for pattern, read in [*DAY_FORMS, MONTH_AND_DAY] for found in pattern.finditer(plain)]


def singular(word):
    if len(word) < 4:
        return word
    if word.endswith("ies"):
        return f"{word[:-3]}y"
    return word[:-1] if word.endswith("s") and not word.endswith("ss") else word


def words_of(text):
    plain = THOUSANDS.sub("", DASHES.sub("-", ACCENTS.sub("", unicodedata.normalize("NFKD", text))).lower())
    written = WORD.findall(plain)
    words = []
    index = 0
    while index < len(written):
        word = written[index]
        tens = TENS.index(word) if word in TENS else -1
        units = SMALL_NUMBERS.index(word) if word in SMALL_NUMBERS else -1
        following = written[index + 1] if index + 1 < len(written) else ""
        after = SMALL_NUMBERS.index(following) if tens >= 0 and following in SMALL_NUMBERS else -1
        joined = 1 <= after <= 9
        if joined:
            index += 1
        words.append(str((tens + 2) * 10 + (after if joined else 0)) if tens >= 0 else str(units) if units >= 0 else word)
        index += 1
    kept = [w for i, w in enumerate(words) if w != "from" or not NUMBER.fullmatch(words[i + 1] if i + 1 < len(words) else "")]
    return [singular(w) if i > 0 and NUMBER.fullmatch(kept[i - 1]) else w for i, w in enumerate(kept)]


def holds_value(text, value):
    day = GOLD_DAY.fullmatch(value.strip())
    if day is not None:
        year, month, day_of_month = (int(part) for part in day.groups())
        return any(m == month and d == day_of_month and (y if y is not None else year) == year for y, m, d in named_days(text))
    wanted = words_of(value)
    rest = DASHES.sub("-", text)
    for pattern, _ in DAY_FORMS:
        rest = pattern.sub(" ", rest)
    words = words_of(rest)
    return bool(wanted) and any(words[start : start + len(wanted)] == wanted for start in range(len(words)))


def verdict_of(question, answer):
    if answer["error"] is not None:
        return "failed"
    if question["kind"] == "unanswerable" or question["answer"] is None:
        return "correct" if answer["notRecorded"] else "made_up"
    if answer["notRecorded"]:
        return "not_recorded"
    if holds_value(answer["answer"], question["answer"]):
        return "correct"
    replaced = ([] if question["previous"] is None else [question["previous"]]) + question["earlier"] if question["kind"] == "changed" else []
    return "outdated" if any(holds_value(answer["answer"], value) for value in replaced) else "wrong"


# --- The causes. ---


def shown_to(version, question, line):
    """The (source, objectId) pairs a version was shown of a question that these files name; None where no line names the question."""
    if version in EVERYTHING:
        return set(question["evidence"])
    if line is None:
        return None
    where = f"the evidence line of {line['workspace']} {line['questionId']}"
    if version in FILLED:
        return set(objects(need(need(line, FILLED[version], (dict,), where), "shown", (list,), where), where))
    hits = line["offExcerpts"] if version in OFF_HOME and "offExcerpts" in line else line["excerpts"]
    shown = set(objects(hits, where))
    if version in WIDE:
        wide = need(line, "wide", (dict,), where)
        shown |= set(objects(need(wide, "first", (list,), where) + need(wide, "later", (list,), where), where))
    return shown


def cause_of(version, question, answer, newest):
    if answer["error"] is not None:
        return "error"
    if newest is False:
        return "not among the hits" if version in RECORDS | STATEMENTS else "not shown"
    verdict = verdict_of(question, answer)
    return {"not_recorded": "not recorded", "outdated": "old value"}.get(verdict, "other")


def last_by_key(path, fields):
    """The lines of a JSON-lines file by (workspace, questionId[, version]), a later line taking the place of an earlier one."""
    found = {}
    for line, where in read_lines(path):
        for key, kinds in fields.items():
            need(line, key, kinds, where)
        found[(line["workspace"], line["questionId"], line.get("version"))] = line
    return found


def sort_causes(answers_file, workspace_dirs, versions):
    questions, times = {}, {}
    for directory in workspace_dirs:
        name, of_workspace, of_objects = read_workspace(directory)
        questions.update({(name, qid): question for qid, question in of_workspace.items()})
        times.update(of_objects)
    answers = last_by_key(
        answers_file,
        {"workspace": (str,), "questionId": (str,), "version": (str,), "answer": (str,), "notRecorded": (bool,), "error": (str, type(None))},
    )
    grades = last_by_key(f"{answers_file}.grades.jsonl", {"workspace": (str,), "questionId": (str,), "version": (str,), "verdict": (str,)})
    evidence = {key[:2]: line for key, line in last_by_key(f"{answers_file}.evidence.jsonl", {"workspace": (str,), "questionId": (str,), "excerpts": (list,)}).items()}
    # As the analysis has it: every question is primary where no question says whether it is.
    labelled = any("primary" in question["labels"] for question in questions.values())
    counts = {version: {"primaryAnswers": 0, "newestShown": 0, "newestKnown": 0, "wrong": 0, **{cause: 0 for cause in CAUSES}} for version in versions}
    wrong = []
    for version in versions:
        of_version = [answer for key, answer in answers.items() if key[2] == version]
        if not of_version:
            fail(f"{answers_file} holds no answer of {version}")
        for answer in of_version:
            key = (answer["workspace"], answer["questionId"], version)
            question = questions.get(key[:2])
            if question is None:
                fail(f"no workspace that was named holds the question {key[1]} of the workspace {key[0]}")
            if labelled and question["labels"].get("primary") is not True:
                continue
            grade = grades.get(key)
            if answer["error"] is None and grade is None:
                fail(f"the answer of {version} to {key[1]} of {key[0]} did not fail and has no grade")
            counts[version]["primaryAnswers"] += 1
            newest = newest_shown(key[0], question["evidence"], shown_to(version, question, evidence.get(key[:2])), times)
            counts[version]["newestKnown"] += newest is not None
            counts[version]["newestShown"] += newest is True
            if answer["error"] is None and grade["verdict"] == "correct":
                continue
            cause = cause_of(version, question, answer, newest)
            counts[version]["wrong"] += 1
            counts[version][cause] += 1
            wrong.append({"workspace": key[0], "questionId": key[1], "version": version, "cause": cause, "newestShown": newest})
    return {
        "answersFile": answers_file,
        "workspaces": sorted({name for name, _ in questions}),
        "versions": versions,
        "primaryFrom": "labels" if labelled else "all",
        "counts": counts,
        "wrong": wrong,
    }


# --- The table. ---


def header_name(version):
    """A version's name for a narrow column head, broken after its first hyphen when long, as tables.py writes it."""
    name = FAST_NAMES.get(version, version)
    head, _, tail = name.partition("-")
    return f"\\sys{{{head}-}}\\newline\\sys{{{tail}}}" if tail and len(name) > 9 else f"\\sys{{{name}}}"


def listed(names):
    return names[0] if len(names) == 1 else f"{', '.join(names[:-1])} and {names[-1]}"


def table_of(result):
    versions = result["versions"]
    counts = result["counts"]
    rows = []
    for label, causes in ROWS:
        cells = []
        for version in versions:
            cell = str(sum(counts[version][cause] for cause in causes))
            cells.append(f"{cell}$^{{\\dagger}}$" if "not shown" in causes and version in RECORDS | STATEMENTS else cell)
        rows.append(" & ".join([label, *cells]) + " \\\\")
    total = " & ".join(["All wrong", *(str(counts[version]["wrong"]) for version in versions)]) + " \\\\"
    caption = (
        "Why the wrong answers to the primary questions were wrong, for each system. An answer is wrong when the LLM judge marked "
        "it incorrect or it failed with an error. Each counts once, under the first row that fits, and a failed answer only as failed."
    )
    note = (
        "Not shown: the newest statement of the gold answer was not among the excerpts the system was shown. Old value: the answer "
        "gave a value the gold answer replaced, as the string-match scorer reads it. Not recorded: the system said the records do not hold "
        "the answer. Other: any other wrong answer."
    )
    lines = [
        "\\begin{table}[!h]",
        f"\\caption{{{caption}}}",
        "\\label{tab:causes}",
        f"% source: {os.path.basename(result['answersFile'])}, its grades and evidence, and the workspaces' questions and streams, by causes.py",
        "\\small",
        # Narrower gaps and smaller names in the head let five versions fit the width of a column.
        "\\setlength{\\tabcolsep}{3pt}",
        f"\\begin{{tabularx}}{{\\columnwidth}}{{@{{}}l{'C' * len(versions)}@{{}}}}",
        "\\toprule",
        " & ".join(["Cause", *(f"{{\\footnotesize {header_name(version)}}}" for version in versions)]) + " \\\\",
        "\\midrule",
        *rows,
        "\\midrule",
        total,
        "\\bottomrule",
        "\\end{tabularx}",
    ]
    with_records = [f"\\sys{{{FAST_NAMES.get(v, v)}}}" for v in versions if v in RECORDS]
    with_statements = [f"\\sys{{{FAST_NAMES.get(v, v)}}}" for v in versions if v in STATEMENTS]
    if with_records or with_statements:
        seen = []
        if with_records:
            seen.append(f"{listed(with_records)} also {'sees' if len(with_records) == 1 else 'see'} records built by extraction from the workspace")
        if with_statements:
            seen.append(f"{listed(with_statements)} also {'sees' if len(with_statements) == 1 else 'see'} statements that code picks from a wider search")
        note += f" $^{{\\dagger}}$ Not among the search hits. {'. '.join(seen)}. The run's files do not show what those held, so the newest statement may have been there."
    lines += [f"\\par\\smallskip\\footnotesize {note}", "\\end{table}"]
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("answers")
    parser.add_argument("--workspace", action="append", required=True)
    parser.add_argument("--versions", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    versions = [version for version in args.versions.split(",") if version]
    if not versions or len(set(versions)) != len(versions):
        fail("--versions names no version, or one twice")
    result = sort_causes(args.answers, args.workspace, versions)
    unknown = sum(1 for one in result["wrong"] if one["newestShown"] is None and one["cause"] != "error")
    if unknown:
        print(f"causes.py: for {unknown} wrong answers it cannot be told whether the newest statement was shown", file=sys.stderr)
    with open(f"{args.out}.json", "w", encoding="utf-8") as file:
        json.dump(result, file, indent=2)
        file.write("\n")
    with open(f"{args.out}.tex", "w", encoding="utf-8") as file:
        file.write(table_of(result))
    for version in versions:
        row = result["counts"][version]
        print(f"{version}: {row['wrong']} wrong of {row['primaryAnswers']}, " + ", ".join(f"{cause} {row[cause]}" for cause in CAUSES if row[cause]))
    print(f"wrote {args.out}.json and {args.out}.tex")


if __name__ == "__main__":
    main()

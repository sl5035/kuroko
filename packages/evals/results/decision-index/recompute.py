#!/usr/bin/env python3
"""Independent recomputation of the follow-up's deciding numbers.

Written from a brief alone, apart from the repository's analysis code. Every number is made
from the raw answer, grade and question files and the freeze file. The analysis file is
opened last, after every number here is fixed, and only to print the two side by side.
Python 3 standard library only: no model, no key, no network.

usage: python3 -I recompute.py <the first study's answers> <the chatter-2000 folder of team-test>
           <freeze file> <analysis-test.json> <the follow-up's answers> [<more of them> ...]
"""
import json
import math
import platform
import random
import sys
from collections import Counter
from fractions import Fraction
from statistics import NormalDist

if len(sys.argv) < 6:
    sys.exit(__doc__)
EARLIER_FILE, QUESTIONS_ROOT, FREEZE_FILE, ANALYSIS_FILE, *NEW_FILES = sys.argv[1:]
QUESTIONS_FILE = QUESTIONS_ROOT + "/team-%d/questions.json"

SEEDS = range(2001, 2021)
KINDS = ("changed", "history", "unchanged", "unanswerable")
VERSIONS = ("decision-index", "rag-deep", "rag-wide")
ANSWER_FIELDS = ("workspace", "questionId", "version", "error")
GRADE_FIELDS = ("workspace", "questionId", "version", "verdict")
BOOTSTRAP_SEED = 20261212
BOOTSTRAP_DRAWS = 10000
Z = NormalDist().inv_cdf(0.975)
# The freeze's rule states these three in words only.
MARGIN = Fraction(5, 100)
HARM_MARGIN = Fraction(-1, 100)
ALPHA = Fraction(5, 100)


def read_jsonl(path, fields):
    """The lines of a JSON-lines file in file order, each checked to carry `fields`."""
    rows = []
    with open(path, encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            missing = [field for field in fields if field not in row]
            if missing:
                raise ValueError("%s line %d lacks %s" % (path, number, missing))
            rows.append(row)
    return rows


def key(row):
    return (row["workspace"], row["questionId"], row["version"])


def load(path, versions=None):
    """One answers file joined to the grades file beside it; `versions` None keeps every line.

    Returns {key: correct}, the facts about the file, and how many lines each key has. An
    answer is correct only if it has no error and its last grade is "correct". Were a key to
    have two answer lines the later would count, as with grades; the facts say if any does.
    """
    def wanted(row):
        return versions is None or row["version"] in versions

    answers = [row for row in read_jsonl(path, ANSWER_FIELDS) if wanted(row)]
    grades = [row for row in read_jsonl(path + ".grades.jsonl", GRADE_FIELDS) if wanted(row)]
    verdicts = {}
    for grade in grades:
        verdicts.setdefault(key(grade), []).append(grade["verdict"])
    last = {k: v[-1] for k, v in verdicts.items()}
    correct = {key(a): a["error"] is None and last.get(key(a)) == "correct" for a in answers}
    lines = Counter(key(a) for a in answers)
    facts = {
        "answer lines": len(answers),
        "distinct (workspace, questionId, version)": len(lines),
        "of those, on more than one line": sum(1 for n in lines.values() if n > 1),
        "answer lines with an error": sum(1 for a in answers if a["error"] is not None),
        "answer lines without a grade": sum(1 for a in answers if key(a) not in last),
        "grade lines": len(grades),
        "graded answers with no answer line": sum(1 for k in last if k not in lines),
        "answers graded more than once": sum(1 for v in verdicts.values() if len(v) > 1),
        "of those, with grades that disagree": sum(1 for v in verdicts.values() if len(set(v)) > 1),
        "errors whose last grade is correct": sum(
            1 for a in answers if a["error"] is not None and last.get(key(a)) == "correct"),
        "answer lines by version": dict(sorted(Counter(a["version"] for a in answers).items())),
        "grade lines by grader": dict(Counter(str(g.get("grader")) for g in grades)),
        "grade lines by verdict": dict(Counter(str(g["verdict"]) for g in grades)),
    }
    return correct, facts, lines


def load_questions():
    """{(workspace, question id): {"kind", "primary"}} from the 20 question files."""
    questions = {}
    for seed in SEEDS:
        workspace = "team-%d" % seed
        with open(QUESTIONS_FILE % seed, encoding="utf-8") as handle:
            for question in json.load(handle):
                where = "%s %s" % (workspace, question["id"])
                primary = question["labels"]["primary"]
                if question["kind"] not in KINDS or not isinstance(primary, bool):
                    raise ValueError("unexpected kind or primary label: " + where)
                if (workspace, question["id"]) in questions:
                    raise ValueError("question listed twice: " + where)
                questions[(workspace, question["id"])] = {"kind": question["kind"], "primary": primary}
    return questions


def keeps(question, condition):
    if condition == "primary":
        return question["primary"]
    if condition.startswith("kind!="):
        return question["kind"] != condition[len("kind!="):]
    raise ValueError("condition not handled: " + condition)


def wilson(correct, n):
    p = correct / n
    scale = 1 + Z * Z / n
    centre = (p + Z * Z / (2 * n)) / scale
    half = Z * math.sqrt(p * (1 - p) / n + Z * Z / (4 * n * n)) / scale
    return centre - half, centre + half


def mcnemar(b, c):
    """Exact two-sided p as a fraction: min(1, 2 * P(X <= min(b, c))), X ~ Bin(b + c, 1/2)."""
    tail = sum(math.comb(b + c, i) for i in range(min(b, c) + 1))
    return min(Fraction(1), Fraction(2 * tail, 2 ** (b + c)))


def holm(pvalues):
    """Holm's step-down adjustment, returned in the order given."""
    order = sorted(range(len(pvalues)), key=lambda i: pvalues[i])
    adjusted, running = [None] * len(pvalues), Fraction(0)
    for rank, i in enumerate(order):
        running = max(running, min(Fraction(1), (len(pvalues) - rank) * pvalues[i]))
        adjusted[i] = running
    return adjusted


def compare(name, questions, answers):
    """`<first>,<second>@<condition>...` over the questions both versions have a line for."""
    pair, *conditions = name.split("@")
    first, second = pair.split(",")
    paired = sorted(q for q, facts in questions.items()
                    if all(keeps(facts, condition) for condition in conditions)
                    and q + (first,) in answers and q + (second,) in answers)
    if not paired:
        raise ValueError("no paired question for " + name)
    ours = [answers[q + (first,)] for q in paired]
    theirs = [answers[q + (second,)] for q in paired]
    first_only = [q for q, x, y in zip(paired, ours, theirs) if x and not y]
    second_only = [q for q, x, y in zip(paired, ours, theirs) if y and not x]
    return {
        "first": first, "second": second, "paired": paired,
        "n": len(paired), "firstCorrect": sum(ours), "secondCorrect": sum(theirs),
        "firstOnly": len(first_only), "secondOnly": len(second_only),
        "firstOnlyQuestions": first_only, "secondOnlyQuestions": second_only,
        "difference": Fraction(len(first_only) - len(second_only), len(paired)),
        "p": mcnemar(len(first_only), len(second_only)),
        "holm": None,
    }


def quantile(ordered, q):
    """Linear interpolation between the two nearest order statistics, at (N - 1) * q."""
    position = (len(ordered) - 1) * q
    below = math.floor(position)
    above = min(below + 1, len(ordered) - 1)
    return ordered[below] + (position - below) * (ordered[above] - ordered[below])


def workspace_interval(per_workspace):
    """Percentile 95% interval of the pooled accuracy over draws of whole workspaces."""
    rng = random.Random(BOOTSTRAP_SEED)
    count = len(per_workspace)
    draws = []
    for _ in range(BOOTSTRAP_DRAWS):
        drawn = [per_workspace[rng.randrange(count)] for _ in range(count)]
        draws.append(sum(right for right, _ in drawn) / sum(n for _, n in drawn))
    draws.sort()
    return quantile(draws, 0.025), quantile(draws, 0.975)


def spread(keys):
    """Which workspaces a list of (workspace, question id) covers, and how many each."""
    per = Counter(k[0] for k in keys)
    names = sorted(per)
    return "%d workspaces, %s to %s, %s questions each" % (
        len(names), names[0], names[-1], "/".join(str(n) for n in sorted(set(per.values()))))


def yes(value):
    return "yes" if value else "NO"


def same(mine, theirs):
    if mine is None or theirs is None:
        return mine is None and theirs is None
    if isinstance(mine, int) and isinstance(theirs, int):
        return mine == theirs
    return math.isclose(mine, theirs, rel_tol=1e-9)


def main():
    with open(FREEZE_FILE, encoding="utf-8") as handle:
        freeze = json.load(handle)
    deciding, harm, bars = freeze["deciding"], freeze["harm"], freeze["bars"]
    questions = load_questions()
    primary = sorted(q for q, facts in questions.items() if facts["primary"])

    print("Independent recomputation of the follow-up's deciding numbers")
    print("Python %s, standard library only. z of the Wilson interval = %r"
          % (platform.python_version(), Z))
    print()
    print("== Questions and freeze")
    print("questions in the 20 question files: %d, primary: %d" % (len(questions), len(primary)))
    print("by kind: %s" % dict(Counter(facts["kind"] for facts in questions.values())))
    print("primary by kind: %s" % dict(Counter(questions[q]["kind"] for q in primary)))
    print("freeze deciding: %s" % deciding)
    print("freeze harm: %s" % harm)
    print("freeze bars: %s" % bars)

    print()
    print("== 4. The new answer files: grades, errors, duplicates")
    answers, new_lines, totals = {}, Counter(), Counter()
    for path in NEW_FILES:
        correct, facts, lines = load(path)
        print(path)
        for label, value in facts.items():
            print("  %-42s %s" % (label, value))
        answers.update(correct)
        new_lines.update(lines)
        for label in ("answer lines", "answer lines with an error", "answer lines without a grade"):
            totals[label] += facts[label]
    twice = sorted(k for k, n in new_lines.items() if n > 1)
    print("all of them together")
    print("  answer lines: %d, distinct (workspace, questionId, version): %d"
          % (totals["answer lines"], len(new_lines)))
    print("  every answer line has a grade: %s (%d without one)"
          % (yes(totals["answer lines without a grade"] == 0), totals["answer lines without a grade"]))
    print("  answer lines with an error: %d" % totals["answer lines with an error"])
    print("  (workspace, questionId, version) on more than one line, within a file or across"
          " the files: %d" % len(twice))
    for k in twice:
        print("    %s x%d" % (k, new_lines[k]))

    print()
    print("== Earlier answers, rag-wide only")
    correct, facts, _ = load(EARLIER_FILE, {"rag-wide"})
    print(EARLIER_FILE)
    for label, value in facts.items():
        print("  %-42s %s" % (label, value))
    print("rag-wide answers that are also in the new files: %d" % len(set(correct) & set(answers)))
    answers.update(correct)
    print("answers used whose question is in no question file: %d"
          % sum(1 for k in answers if k[:2] not in questions))

    print()
    print('== 1. Accuracy on the primary questions (correct = no error and last grade "correct")')
    accuracy = {}
    for version in VERSIONS:
        asked = [q for q in primary if q + (version,) in answers]
        right = sum(answers[q + (version,)] for q in asked)
        low, high = wilson(right, len(asked))
        accuracy[version] = {"n": len(asked), "correct": right, "accuracy": right / len(asked),
                             "low": low, "high": high}
        print("%-15s answered %d of the %d primary questions (%s)" % (
            version, len(asked), len(primary), spread(asked)))
        print("%-15s correct %d, accuracy %.6f, Wilson 95%% [%.6f, %.6f]" % (
            "", right, right / len(asked), low, high))

    print()
    print("== 2. Paired comparisons (questions both versions have an answer line for)")
    results = {name: compare(name, questions, answers) for name in deciding + harm}
    for name, adjusted in zip(deciding, holm([results[name]["p"] for name in deciding])):
        results[name]["holm"] = adjusted
    for name, r in results.items():
        print(name)
        print("  paired n %d (%s)" % (r["n"], spread(r["paired"])))
        print("  %s correct %d, %s correct %d" % (r["first"], r["firstCorrect"], r["second"], r["secondCorrect"]))
        print("  only %s right %d, only %s right %d" % (r["first"], r["firstOnly"], r["second"], r["secondOnly"]))
        print("  difference (%d - %d) / %d = %+.6f" % (
            r["firstOnly"], r["secondOnly"], r["n"], float(r["difference"])))
        print("  exact McNemar p %.15e" % float(r["p"]))
        if r["holm"] is None:
            print("  Holm p: none, not one of the two deciding comparisons")
        else:
            print("  Holm p over the %d deciding comparisons %.15e" % (len(deciding), float(r["holm"])))
    for name in harm:
        r = results[name]
        print("discordant questions of the harm check, " + name)
        for label, listed in (("only %s right" % r["first"], r["firstOnlyQuestions"]),
                              ("only %s right" % r["second"], r["secondOnlyQuestions"])):
            for workspace, question in listed:
                print("  %-28s %s %s (%s)" % (label, workspace, question, questions[(workspace, question)]["kind"]))

    print()
    print("== 3. Interval for decision-index on the primary questions, whole workspaces drawn again")
    per_workspace = []
    for workspace in sorted({q[0] for q in primary}):
        asked = [q for q in primary if q[0] == workspace and q + ("decision-index",) in answers]
        if asked:
            per_workspace.append((sum(answers[q + ("decision-index",)] for q in asked), len(asked)))
            print("  %s %d/%d" % (workspace, per_workspace[-1][0], per_workspace[-1][1]))
    boot_low, boot_high = workspace_interval(per_workspace)
    print("%d workspaces drawn with replacement %d times, random.Random(%d), percentile interval"
          % (len(per_workspace), BOOTSTRAP_DRAWS, BOOTSTRAP_SEED))
    print("(linear interpolation between order statistics): 95%% [%.6f, %.6f]" % (boot_low, boot_high))

    print()
    print("== The freeze's rule, condition by condition")
    di = accuracy["decision-index"]
    share = Fraction(di["correct"], len(primary))
    lower, higher = Fraction(str(bars["lower"])), Fraction(str(bars["higher"]))
    floor = min(di["low"], boot_low)
    wide, deep, harmed = results[deciding[0]], results[deciding[1]], results[harm[0]]
    one = share >= lower
    print("(1) bar: decision-index correct on %d of the %d primary questions = %.6f (answer lines for %d)"
          % (di["correct"], len(primary), float(share), di["n"]))
    print("    at least %s: %s. at least %s: %s." % (bars["lower"], yes(one), bars["higher"], yes(share >= higher)))
    print("    room to spare: low end %.6f, the lower of Wilson %.6f and workspace draws %.6f;"
          % (floor, di["low"], boot_low))
    print("    at or above %s: %s. at or above %s: %s." % (
        bars["lower"], yes(floor >= bars["lower"]), bars["higher"], yes(floor >= bars["higher"])))
    two = wide["difference"] >= MARGIN and wide["holm"] < ALPHA
    print("(2) %s: paired set is all %d primary questions: %s" % (deciding[0], len(primary), yes(wide["paired"] == primary)))
    print("    difference %+.6f, at least +0.05: %s. Holm p %.3e, below 0.05: %s. holds: %s" % (
        float(wide["difference"]), yes(wide["difference"] >= MARGIN), float(wide["holm"]),
        yes(wide["holm"] < ALPHA), yes(two)))
    first_ten = [q for q in primary if q[0] <= "team-2010"]
    three = deep["difference"] >= MARGIN and deep["holm"] < ALPHA
    print("(3) %s: paired set is the %d primary questions of team-2001 to team-2010: %s" % (
        deciding[1], len(first_ten), yes(deep["paired"] == first_ten)))
    print("    difference %+.6f, at least +0.05: %s. Holm p %.3e, below 0.05: %s. holds: %s" % (
        float(deep["difference"]), yes(deep["difference"] >= MARGIN), float(deep["holm"]),
        yes(deep["holm"] < ALPHA), yes(three)))
    first_four = sorted(q for q, facts in questions.items()
                        if q[0] <= "team-2004" and facts["kind"] in ("unchanged", "unanswerable"))
    four = harmed["difference"] >= HARM_MARGIN
    print("(4) %s: paired set is the %d unchanged and unanswerable questions of team-2001 to team-2004: %s" % (
        harm[0], len(first_four), yes(harmed["paired"] == first_four)))
    print("    decision-index %d, rag-wide %d of %d: difference %+.6f, no lower than -0.01: %s."
          " answers at least as many: %s. holds: %s" % (
              harmed["firstCorrect"], harmed["secondCorrect"], harmed["n"], float(harmed["difference"]),
              yes(four), yes(harmed["firstCorrect"] >= harmed["secondCorrect"]), yes(four)))
    print("all four hold: %s" % yes(one and two and three and four))

    # Only now is the analysis file opened, to set its numbers beside the ones above.
    with open(ANALYSIS_FILE, encoding="utf-8") as handle:
        analysis = json.load(handle)
    rows = []
    for version in VERSIONS:
        found = [a for a in analysis["accuracy"] if a["version"] == version]
        if len(found) != 1:
            raise ValueError("analysis file: %d accuracy entries for %s" % (len(found), version))
        theirs, mine = found[0]["grader"]["primary"], accuracy[version]
        rows += [
            (version + " primary n", mine["n"], theirs["n"]),
            (version + " primary correct", mine["correct"], theirs["correct"]),
            (version + " primary accuracy", mine["accuracy"], theirs["accuracy"]),
            (version + " primary interval low", mine["low"], theirs["interval"]["low"]),
            (version + " primary interval high", mine["high"], theirs["interval"]["high"]),
        ]
    for name, mine in results.items():
        found = [c for c in analysis["comparisons"] if c["name"] == name]
        if len(found) != 1:
            raise ValueError("analysis file: %d comparisons named %s" % (len(found), name))
        theirs = found[0]
        rows += [(name + " " + field, mine[field], theirs[field])
                 for field in ("n", "firstCorrect", "secondCorrect", "firstOnly", "secondOnly")]
        rows += [
            (name + " difference", float(mine["difference"]), theirs["difference"]),
            (name + " pValue", float(mine["p"]), theirs["pValue"]),
            (name + " holmP", None if mine["holm"] is None else float(mine["holm"]), theirs["holmP"]),
        ]
    print()
    print("== Beside the analysis file (a float is the same within a relative 1e-9)")
    print("%-66s %-24s %-24s %s" % ("number", "recomputed", "analysis file", "same"))
    for label, mine, theirs in rows:
        print("%-66s %-24r %-24r %s" % (label, mine, theirs, yes(same(mine, theirs))))
    print("workspace-draw interval of decision-index on the primary questions: recomputed"
          " [%.6f, %.6f]; the fields the brief names in the analysis file hold no such interval"
          % (boot_low, boot_high))

    print()
    print("== Mismatches beyond rounding")
    differing = [row for row in rows if not same(row[1], row[2])]
    if not differing:
        print("none: all %d numbers compared are the same" % len(rows))
    for label, mine, theirs in differing:
        print("%s: recomputed %r, analysis file %r" % (label, mine, theirs))


if __name__ == "__main__":
    main()

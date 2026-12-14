"""Write the follow-up section's tables and numbers from the decision index's own files, so that no number is typed by hand.

usage: followup.py --freeze <freeze.json> --analysis <analysis.json> --report <report.json> --index <picks.summary.json>
           --ablation <ablation.json> --posthoc <posthoc.json> --spend <spend.json> --spend-root <dir> --out <dir>

The tables are whole LaTeX floats in <out>/followup-<name>.tex, and the numbers the prose quotes are macros in
<out>/followup-numbers.tex. Reads only, calls no model.
"""
import argparse
import json
import os
import statistics

from tables import cents, p_text, pct, points, seconds, spend

NEW = ("rag-deep", "decision-index")
BASELINE = "rag-wide"
ASKS = [
    ("changed", "tracker-now", "Tracker value now"),
    ("history", "changed-when", "When it changed"),
    ("history", "value-before", "Value before the change"),
    ("history", "tracker-before", "Tracker value before"),
    ("history", "tracker-on-day", "Tracker value on a day"),
    ("unchanged", "value-now", "Unchanged value now"),
    ("unchanged", "tracker-unchanged", "Unchanged tracker value"),
    ("unanswerable", "unanswerable", "Not recorded"),
]


def sys_name(version):
    return f"\\sys{{{version}}}"


def interval(low, high, digits=1):
    return f"[{pct(low, digits)}, {pct(high, digits)}]"


def of(correct, n):
    return f"{correct} of {n}"


def main_table(analysis, report):
    accuracy = {row["version"]: row for row in analysis["accuracy"]}
    time = {row["version"]: row for row in analysis["timeAndCost"]}
    rows = []
    for version, note in ((BASELINE, ""), ("rag-deep", "$^{\\dagger}$"), ("decision-index", ""), ("read-all", "$^{\\dagger}$")):
        primary = accuracy[version]["grader"]["primary"]
        by_rule = accuracy[version]["rule"]["primary"]
        own = report["versions"].get(version, {}).get("primary")
        reach = (own or {}).get("reach")
        shown = "n/a" if reach is None else f"{pct(reach['share'])}"
        with_it = "n/a" if reach is None or reach["shown"] == 0 else pct(reach["correctWhenShown"] / reach["shown"])
        without = "n/a" if reach is None or reach["notShown"] == 0 else of(reach["correctWhenNotShown"], reach["notShown"])
        tokens = time[version]["meanInputTokens"]
        rows.append(
            f"{sys_name(version)}{note} & {primary['n']} & {pct(primary['accuracy'])} {interval(primary['interval']['low'], primary['interval']['high'], 0)} & "
            f"{pct(by_rule['accuracy'])} & {shown} & {with_it} & {without} & {tokens:,.0f} & {cents(time[version]['meanUsd'])} \\\\"
        )
    return "\n".join(
        [
            "\\begin{table*}[t]",
            "\\caption{The decision index on the test workspaces' primary questions, beside the best existing one-call method, the same "
            "budget filled by the product's own ranking, and reading the whole workspace. Correct answers in percent by the LLM judge "
            "with Wilson 95\\% intervals, and by the string-match scorer. The gold chunk is the one that states the newest value. Tokens and cost are "
            "the mean of one answer, and leave out the index's one reading of each workspace.}",
            "\\label{tab:followup-main}",
            "\\small",
            "\\begin{tabularx}{\\textwidth}{@{}lCp{0.15\\textwidth}CCCCCC@{}}",
            "\\toprule",
            "System & Questions & Correct, judge & Correct, string match & Gold chunk shown & Correct with it & Correct without it & Input tokens & Cost per answer (cents) \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\par\\smallskip\\footnotesize $^{\\dagger}$ On 10 of the 20 workspaces. What the two earlier systems were shown was not kept by chunk.",
            "\\end{table*}",
            "",
        ]
    )


def ends(row):
    """The two ends of a comparison's interval; a comparison with no pair of answers has none."""
    return (row["interval"] or {}).get("low"), (row["interval"] or {}).get("high")


def comparison_row(label, scope, row, holm=True):
    low, high = ends(row)
    cell = f"{points(row['difference'])} [{points(low)}, {points(high)}]"
    return (
        f"{label} & {scope} & {row['n']} & {row['firstOnly']} / {row['secondOnly']} & {cell} & {p_text(row['pValue'])} & "
        f"{p_text(row['holmP']) if holm and row['holmP'] is not None else ''} \\\\"
    )


def verdicts(freeze, analysis, report):
    """Each condition of the rule with whether it held, from the files alone."""
    comparisons = {row["name"]: row for row in analysis["comparisons"]}
    accuracy = {row["version"]: row for row in analysis["accuracy"]}
    primary = accuracy["decision-index"]["grader"]["primary"]
    over = report["versions"]["decision-index"]["primary"]["overWorkspaces"]
    low = min(primary["interval"]["low"], over["low"])
    wide, deep = comparisons[freeze["deciding"][0]], comparisons[freeze["deciding"][1]]
    harm = comparisons[freeze["harm"][0]]
    beats = lambda row: row["difference"] is not None and row["difference"] >= 0.05 and row["holmP"] is not None and row["holmP"] < 0.05
    made = dict(
        barLower=primary["accuracy"] >= freeze["bars"]["lower"],
        barHigher=primary["accuracy"] >= freeze["bars"]["higher"],
        barLowerWithRoom=low >= freeze["bars"]["lower"],
        barHigherWithRoom=low >= freeze["bars"]["higher"],
        beatsWide=beats(wide),
        beatsDeep=beats(deep),
        noHarm=harm["difference"] is not None and harm["difference"] >= -0.01,
        lowEnd=low,
    )
    made["met"] = made["barLower"] and made["beatsWide"] and made["beatsDeep"] and made["noHarm"]
    return made


def deciding_table(freeze, analysis, held):
    comparisons = {row["name"]: row for row in analysis["comparisons"]}
    wide, deep = comparisons[freeze["deciding"][0]], comparisons[freeze["deciding"][1]]
    harm = comparisons[freeze["harm"][0]]
    primary = next(row for row in analysis["accuracy"] if row["version"] == "decision-index")["grader"]["primary"]
    yes = lambda value: "Yes" if value else "No"
    room = lambda value: "" if value else ", but not with room to spare"
    bar = f"{pct(primary['accuracy'])}\\%, and the lower bound of its 95\\% interval is {pct(held['lowEnd'])}\\%"
    failed = [
        name
        for name, ok in (("the bar", held["barLower"]), ("the first comparison", held["beatsWide"]), ("the second comparison", held["beatsDeep"]), ("the harm check", held["noHarm"]))
        if not ok
    ]
    met = "Yes" if held["met"] else f"No, by {' and '.join(failed)}{' alone' if len(failed) == 1 else ''}"
    verdict = lambda label, cell: f"\\multicolumn{{2}}{{@{{}}l}}{{{label}}} & \\multicolumn{{5}}{{l}}{{{cell}}} \\\\"
    return "\n".join(
        [
            "\\begin{table*}[t]",
            "\\caption{The follow-up's rule, fixed in its freeze before any test question was ranked by the index. Differences in points on "
            "the same questions, positive when the decision index is ahead, with 95\\% bootstrap intervals over workspaces. Wins / losses "
            "count the questions only the first, or only the second, answered correctly. The harm check takes no Holm correction.}",
            "\\label{tab:followup-deciding}",
            "\\small",
            "\\begin{tabularx}{\\textwidth}{@{}p{0.27\\textwidth}p{0.2\\textwidth}ccp{0.17\\textwidth}CC@{}}",
            "\\toprule",
            "Compared & Questions & $n$ & Wins / losses & Difference (95\\% interval) & Exact McNemar $p$ & Holm $p$ \\\\",
            "\\midrule",
            comparison_row(f"{sys_name('decision-index')} vs {sys_name(BASELINE)}", "Primary", wide),
            comparison_row(f"{sys_name('decision-index')} vs {sys_name('rag-deep')}", "Primary, 10 workspaces", deep),
            comparison_row(f"{sys_name('decision-index')} vs {sys_name(BASELINE)}", "Unchanged and unanswerable, 4 workspaces", harm, holm=False),
            "\\midrule",
            "\\multicolumn{2}{@{}l}{\\emph{The rule's four conditions}} & \\multicolumn{5}{l}{\\emph{Held?}} \\\\",
            verdict("1. At least 80\\% of the primary questions correct", f"{yes(held['barLower'])}: {bar}{room(held['barLowerWithRoom'])}"),
            verdict("\\quad At least 85\\%, the higher bar", f"{yes(held['barHigher'])}{room(held['barHigherWithRoom'])}"),
            verdict(f"2. Beats {sys_name(BASELINE)} by 5 points, Holm $p<0.05$", yes(held["beatsWide"])),
            verdict(f"3. Beats {sys_name('rag-deep')} by 5 points, Holm $p<0.05$", yes(held["beatsDeep"])),
            verdict(
                "4. No more than 1 point of harm",
                f"{yes(held['noHarm'])}: {harm['firstCorrect']} against {harm['secondCorrect']} of {harm['n']} answers",
            ),
            verdict("\\textbf{Rule met}", f"\\textbf{{{met}}}"),
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table*}",
            "",
        ]
    )


def kinds_table(report):
    by = {(row["kind"], row["asks"]): row for row in report["kinds"].get("decision-index", [])}
    rows = []
    for kind, asks, label in ASKS:
        row = by.get((kind, asks))
        if row is None:
            continue
        rows.append(f"{label} & {row['own']['n']} & {row['own']['correct']} & {row['baseline']['correct']} \\\\")
    total = lambda side: sum(row[side]["correct"] for row in by.values())
    rows.append("\\midrule")
    rows.append(f"All of them & {sum(row['own']['n'] for row in by.values())} & {total('own')} & {total('baseline')} \\\\")
    return "\n".join(
        [
            "\\begin{table}[t]",
            "\\caption{The other kinds of question on test workspaces 2001 to 2004: correct answers by the LLM judge.}",
            "\\label{tab:followup-kinds}",
            "\\small",
            "\\begin{tabularx}{\\columnwidth}{@{}lCCC@{}}",
            "\\toprule",
            f"Question & $n$ & {sys_name('decision-index')} & {sys_name(BASELINE)} \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table}",
            "",
        ]
    )


SLICES = [
    ("All primary questions", "primary"),
    ("The change was told in chat", "primary@lastChangePlace=chat"),
    ("\\quad in a meeting", "primary@lastChangePlace=meeting"),
    ("\\quad by editing the document", "primary@lastChangePlace=document"),
    ("The change was told in the same words", "primary@lastChangeWording=same"),
    ("\\quad in other words", "primary@lastChangeWording=other"),
    ("\\quad by reference only", "primary@lastChangeWording=reference"),
    ("The document was saved again (stale container)", "primary@staleContainer=true"),
    ("\\quad its control", "primary@staleContainer=false"),
    ("The newest statement was among the top 8 hits", "primary@newestShown=yes"),
    ("\\quad was not among them", "primary@newestShown=no"),
    ("A look-alike line is present", "primary@lookAlike!=none"),
    ("\\quad none is", "primary@lookAlike=none"),
]


def slice_cells(row):
    low, high = ends(row)
    return (
        f"{row['n']} & {pct(row['secondCorrect'] / row['n'])} & {pct(row['firstCorrect'] / row['n'])} & "
        f"{points(row['difference'])} [{points(low)}, {points(high)}]"
    )


def slices_table(analysis):
    comparisons = {row["name"]: row for row in analysis["comparisons"]}
    rows = [
        f"{label} & {slice_cells(comparisons[f'decision-index,{BASELINE}@{scope}'])} & {slice_cells(comparisons[f'decision-index,rag-deep@{scope}'])} \\\\"
        for label, scope in SLICES
    ]
    return "\n".join(
        [
            "\\begin{table*}[!h]",
            "\\caption{The decision index by slice of the primary questions: against \\sys{rag-wide} on all 20 test workspaces, and against "
            "\\sys{rag-deep}, the same budget filled by the product's own ranking, on the 10 both answered. Correct answers in percent by the "
            "LLM judge, and the difference in points with its 95\\% bootstrap interval over workspaces. Only the first row decides. Whether "
            "the newest statement was among the top 8 hits is a label of the question, from the product's standard search.}",
            "\\label{tab:followup-slices}",
            "\\small",
            "\\begin{tabularx}{\\textwidth}{@{}p{0.27\\textwidth}cCCp{0.13\\textwidth}cCCp{0.13\\textwidth}@{}}",
            "\\toprule",
            f" & \\multicolumn{{4}}{{c}}{{Against {sys_name(BASELINE)}}} & \\multicolumn{{4}}{{c}}{{Against {sys_name('rag-deep')}}} \\\\",
            f"Questions & $n$ & {sys_name(BASELINE)} & Index & Difference & $n$ & {sys_name('rag-deep')} & Index & Difference \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table*}",
            "",
        ]
    )


RANKINGS = [
    ("chunk vectors", "The chunks' own vectors", "No"),
    ("chunk vectors, settled first", "The chunks' own vectors", "Yes"),
    ("chunk and sentence vectors", "With the sentences' vectors", "No"),
    ("chunk and sentence vectors, settled first", "With the sentences' vectors", "Yes"),
]
REACH_CELLS = ["all", "place=chat", "place=meeting", "place=document", "wording=same", "wording=other", "wording=reference"]


def reach_table(ablation):
    rows = []
    for name, searched, first in RANKINGS:
        made = ablation["rankings"][name]
        cells = " & ".join(pct(made["cells"][cell]["share"]) for cell in REACH_CELLS)
        rows.append(f"{searched} & {first} & {cells} & {made['medianRank']:.0f} \\\\")
    questions = ablation["rankings"][RANKINGS[0][0]]["cells"]["all"]["n"]
    return "\n".join(
        [
            "\\begin{table*}[t]",
            "\\caption{Which part of the index brings the newest statement into the budget. The share of the "
            f"{questions} primary test questions, in percent, whose gold chunk is among the chunks that fill "
            f"{ablation['budget']:,} characters, for four dense rankings. The last row is the decision index. Worked out after the "
            "test from the kept vectors and replies, with no new answer, so it says what each ranking would show and decides nothing.}",
            "\\label{tab:followup-reach}",
            "\\small",
            "\\begin{tabularx}{\\textwidth}{@{}p{0.2\\textwidth}cCCCCCCCC@{}}",
            "\\toprule",
            " & & & \\multicolumn{3}{c}{The change was told in} & \\multicolumn{3}{c}{In what words} & \\\\",
            "Searched & Settled first & All & Chat & A meeting & The document & The same & Other & By reference & Median rank of the gold chunk \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table*}",
            "",
        ]
    )


CAUSES = [
    ("The newest statement was not shown", None),
    ("\\quad the notes did not flag its chunk", "not shown: the reading did not flag the chunk"),
    ("\\quad flagged, ranked past the budget", "not shown: flagged, past the budget"),
    ("\\quad flagged, ranked past the first 100", "not shown: flagged, past the first 100"),
    ("Shown, and a replaced value given", "shown: gave a replaced value"),
    ("Shown, and another value given", "shown: gave another value"),
    ("Shown, and called not recorded", "shown: said it is not recorded"),
    ("Shown, and the string-match scorer accepts the answer", "shown: the rule scorer accepts the answer"),
]


def not_shown(causes):
    return sum(count for cause, count in causes.items() if cause.startswith("not shown"))


def causes_table(posthoc):
    index, deep = posthoc["causes"]["decision-index"], posthoc["causes"]["rag-deep"]
    rows = []
    for label, cause in CAUSES:
        if cause is None:
            rows.append(f"{label} & {not_shown(index['causes'])} & {not_shown(deep['causes'])} \\\\")
        elif cause.startswith("not shown"):
            rows.append(f"{label} & {index['causes'].get(cause, 0)} & \\\\")
        elif index["causes"].get(cause, 0) or deep["causes"].get(cause, 0):
            rows.append(f"{label} & {index['causes'].get(cause, 0)} & {deep['causes'].get(cause, 0)} \\\\")
    return "\n".join(
        [
            "\\begin{table}[t]",
            "\\caption{Why the two new systems' wrong answers to the primary questions were wrong, as the run's files say. "
            "Counted after the test.}",
            "\\label{tab:followup-causes}",
            "\\small",
            "\\begin{tabularx}{\\columnwidth}{@{}Lcc@{}}",
            "\\toprule",
            f"Cause & {sys_name('decision-index')} & {sys_name('rag-deep')} \\\\",
            "\\midrule",
            f"Questions & {index['questions']} & {deep['questions']} \\\\",
            f"Wrong answers & {index['wrong']} & {deep['wrong']} \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table}",
            "",
        ]
    )


def spend_numbers(own, before):
    """What the follow-up's calls cost, and with the first study's recorded spend, what both came to."""
    parts = own["parts"]
    practice = sum(usd for name, usd in parts.items() if name.startswith("practice"))
    index = parts["test: the index's reading"] + parts["test: vectors"]
    return {
        "FuSpend": f"{own['followUp']:.2f}",
        "FuSpendPractice": f"{practice:.2f}",
        "FuSpendIndex": f"{index:.2f}",
        "FuSpendAnswers": f"{parts['test: answers']:.2f}",
        "FuSpendGrading": f"{parts['test: grading']:.2f}",
        "FuSpendAll": f"{before + own['followUp']:.2f}",
    }


def later_numbers(ablation, posthoc):
    """The numbers of the two looks made after the test."""
    macros = {}
    for name, key in zip((name for name, _, _ in RANKINGS), ("Chunks", "ChunksSettled", "Sentences", "Used")):
        made = ablation["rankings"][name]
        macros[f"FuReach{key}"] = pct(made["cells"]["all"]["share"])
        macros[f"FuReach{key}Reference"] = pct(made["cells"]["wording=reference"]["share"])
        macros[f"FuReach{key}Chat"] = pct(made["cells"]["place=chat"]["share"])
    macros["FuFillingChecked"] = str(ablation["check"]["questions"])
    macros["FuFillingSame"] = str(ablation["check"]["sameChunks"])
    unchanged = [made for cell, made in ablation["otherKinds"].items() if cell.startswith("unchanged, ")]
    macros["FuUnchangedShown"] = str(sum(made["shown"] for made in unchanged))
    macros["FuUnchangedKnown"] = str(sum(made["n"] for made in unchanged))
    index, deep = posthoc["causes"]["decision-index"], posthoc["causes"]["rag-deep"]
    macros["FuWrongIndex"] = str(index["wrong"])
    macros["FuWrongDeep"] = str(deep["wrong"])
    macros["FuWrongNotShownIndex"] = str(not_shown(index["causes"]))
    macros["FuWrongNotShownDeep"] = str(not_shown(deep["causes"]))
    macros["FuWrongNotFlagged"] = str(index["causes"].get("not shown: the reading did not flag the chunk", 0))
    macros["FuWrongPastBudget"] = str(index["causes"].get("not shown: flagged, past the budget", 0))
    macros["FuWrongPastPicked"] = str(index["causes"].get("not shown: flagged, past the first 100", 0))
    macros["FuWrongRuleAccepts"] = str(index["causes"].get("shown: the rule scorer accepts the answer", 0))
    misread = sum(count for cause, count in index["causes"].items() if cause.startswith("shown") and "rule scorer" not in cause)
    macros["FuWrongMisread"] = str(misread)
    unseen = posthoc["notShown"]["decision-index"]
    macros["FuUnseen"] = str(unseen["questions"])
    macros["FuUnseenReference"] = str(unseen["byWording"].get("reference", 0))
    macros["FuUnseenChat"] = str(unseen["byPlace"].get("chat", 0))
    for name, key in (
        ("decision-index against rag-wide, primary", "RuleVsWide"),
        ("decision-index against rag-deep, primary", "RuleVsDeep"),
        ("decision-index against rag-wide, unchanged and unanswerable", "RuleHarm"),
    ):
        row = posthoc["scorers"][name]["rule"]
        macros[f"Fu{key}First"] = str(row["first"])
        macros[f"Fu{key}Second"] = str(row["second"])
        macros[f"Fu{key}N"] = str(row["n"])
        macros[f"Fu{key}Wins"] = str(row["firstOnly"])
        macros[f"Fu{key}Losses"] = str(row["secondOnly"])
        macros[f"Fu{key}Diff"] = points((row["first"] - row["second"]) / row["n"])
    for version, key in (("decision-index", "Index"), ("rag-wide", "Wide"), ("rag-deep", "Deep"), ("read-all", "ReadAll")):
        row = posthoc["narrower"][version]
        macros[f"FuNarrowerHeld{key}"] = str(row["ruleAccepts"])
        macros[f"FuNarrowerRejected{key}"] = str(row["graderRejectsOfThose"])
        other = posthoc["notNarrower"][version]
        macros[f"FuOtherHeld{key}"] = str(other["ruleAccepts"])
        macros[f"FuOtherRejected{key}"] = str(other["graderRejectsOfThose"])
    for field, key in (("indexWrong", "Wrong"), ("indexWrongThoughShown", "Misread")):
        row = posthoc[field]
        macros[f"Fu{key}ReadAllAnswered"] = str(row["readAll"]["answered"])
        macros[f"Fu{key}ReadAllRight"] = str(row["readAll"]["right"])
        macros[f"Fu{key}WideRight"] = str(row["ragWide"]["right"])
    return macros


def numbers(freeze, analysis, report, index, held, later):
    accuracy = {row["version"]: row for row in analysis["accuracy"]}
    time = {row["version"]: row for row in analysis["timeAndCost"]}
    comparisons = {row["name"]: row for row in analysis["comparisons"]}
    macros = {}
    for version, key in (("decision-index", "Index"), ("rag-deep", "Deep"), (BASELINE, "Wide"), ("read-all", "ReadAll")):
        primary = accuracy[version]["grader"]["primary"]
        macros[f"FuAcc{key}"] = pct(primary["accuracy"])
        macros[f"FuLow{key}"] = pct(primary["interval"]["low"])
        macros[f"FuHigh{key}"] = pct(primary["interval"]["high"])
        macros[f"FuN{key}"] = str(primary["n"])
        macros[f"FuCorrect{key}"] = str(primary["correct"])
        macros[f"FuRule{key}"] = pct(accuracy[version]["rule"]["primary"]["accuracy"])
        macros[f"FuTokens{key}"] = f"{time[version]['meanInputTokens']:,.0f}"
        macros[f"FuCost{key}"] = cents(time[version]["meanUsd"])
        macros[f"FuMed{key}"] = seconds(time[version]["medianMs"])
    for version, key in (("decision-index", "Index"), ("rag-deep", "Deep")):
        own = report["versions"][version]["primary"]
        reach = own["reach"]
        macros[f"FuReach{key}"] = pct(reach["share"])
        macros[f"FuShown{key}"] = of(reach["shown"], reach["known"])
        macros[f"FuRightShown{key}"] = of(reach["correctWhenShown"], reach["shown"])
        macros[f"FuRightShownShare{key}"] = pct(reach["correctWhenShown"] / reach["shown"]) if reach["shown"] else "n/a"
        macros[f"FuRightUnshown{key}"] = of(reach["correctWhenNotShown"], reach["notShown"])
        macros[f"FuChunks{key}"] = f"{reach['medianChunksShown']:.0f}"
        macros[f"FuOverLow{key}"] = pct(own["overWorkspaces"]["low"])
        macros[f"FuOverHigh{key}"] = pct(own["overWorkspaces"]["high"])
        macros[f"FuModelMs{key}"] = f"{own['medianMs']:.0f}"
        same = report["versions"][version]["baselineOnTheSame"]
        macros[f"FuWideOnSame{key}"] = pct(same["accuracy"])
    for name, key in ((freeze["deciding"][0], "VsWide"), (freeze["deciding"][1], "VsDeep"), (freeze["harm"][0], "Harm")):
        row = comparisons[name]
        macros[f"Fu{key}N"] = str(row["n"])
        macros[f"Fu{key}Diff"] = points(row["difference"])
        macros[f"Fu{key}Gap"] = "n/a" if row["difference"] is None else f"{abs(100 * row['difference']):.1f}"
        macros[f"Fu{key}Low"], macros[f"Fu{key}High"] = (points(end) for end in ends(row))
        macros[f"Fu{key}Wins"] = str(row["firstOnly"])
        macros[f"Fu{key}Losses"] = str(row["secondOnly"])
        macros[f"Fu{key}P"] = p_text(row["pValue"])
        macros[f"Fu{key}Holm"] = p_text(row["holmP"])
        macros[f"Fu{key}First"] = str(row["firstCorrect"])
        macros[f"Fu{key}Second"] = str(row["secondCorrect"])
    for name, key in (
        ("decision-index,rag-deep@primary@lastChangeWording=other", "DeepOther"),
        ("decision-index,rag-deep@primary@lastChangeWording=same", "DeepSame"),
        ("decision-index,rag-deep@primary@lastChangeWording=reference", "DeepReference"),
        ("decision-index,rag-wide@primary@lastChangePlace=document", "Document"),
        ("decision-index,rag-wide@primary@lastChangePlace=chat", "Chat"),
        ("decision-index,rag-wide@primary@lastChangePlace=meeting", "Meeting"),
        ("decision-index,rag-wide@primary@newestShown=yes", "Found"),
        ("decision-index,rag-wide@asks=value-before", "Before"),
        ("decision-index,read-all@primary", "VsReadAll"),
        ("rag-deep,rag-wide@primary", "DeepVsWide"),
        ("decision-index,rag-wide@kind=history", "History"),
        ("decision-index,rag-wide@primary@newestShown=no", "Missed"),
        ("decision-index,rag-wide@primary@staleContainer=true", "Stale"),
        ("decision-index,rag-wide@primary@lookAlike!=none", "LookAlike"),
    ):
        row = comparisons.get(name)
        if row is None:
            continue
        macros[f"Fu{key}N"] = str(row["n"])
        macros[f"Fu{key}First"] = pct(row["firstCorrect"] / row["n"]) if row["n"] else "n/a"
        macros[f"Fu{key}Second"] = pct(row["secondCorrect"] / row["n"]) if row["n"] else "n/a"
        macros[f"Fu{key}Diff"] = points(row["difference"])
        macros[f"Fu{key}P"] = p_text(row["pValue"])
        macros[f"Fu{key}Wins"] = str(row["firstOnly"])
        macros[f"Fu{key}Losses"] = str(row["secondOnly"])
    macros["FuTokensReadAllTimes"] = f"{time['read-all']['meanInputTokens'] / time['decision-index']['meanInputTokens']:.0f}"
    macros["FuCostReadAllTimes"] = f"{time['read-all']['meanUsd'] / time['decision-index']['meanUsd']:.1f}"
    flagged = report["index"]["primary"]
    macros["FuGoldFlagged"] = of(flagged["goldFlagged"], flagged["goldKnown"])
    macros["FuGoldFlaggedShare"] = pct(flagged["goldFlagged"] / flagged["goldKnown"])
    macros["FuGoldFirstTen"] = pct(flagged["goldInFirst"]["10"] / flagged["goldKnown"])
    macros["FuGoldFirstThirty"] = pct(flagged["goldInFirst"]["30"] / flagged["goldKnown"])
    macros["FuGoldMedianRank"] = "n/a" if flagged["medianRank"] is None else f"{flagged['medianRank']:.0f}"
    rows = index["workspaces"]
    chunks = sum(row["chunks"] for row in rows)
    macros["FuIndexChunks"] = f"{statistics.mean(row['chunks'] for row in rows):,.0f}"
    macros["FuIndexSettledShare"] = pct(sum(row["settled"] for row in rows) / chunks)
    macros["FuIndexNotedShare"] = pct(sum(row["withNotes"] for row in rows) / chunks)
    macros["FuIndexUsd"] = f"{statistics.mean(row['notesUsd'] for row in rows):.2f}"
    macros["FuIndexUsdAll"] = f"{sum(row['notesUsd'] for row in rows):.2f}"
    macros["FuIndexSeconds"] = f"{statistics.median(row['readingSeconds'] for row in rows):.0f}"
    macros["FuIndexUnreadable"] = str(sum(row["unreadable"] for row in rows))
    macros["FuRankingMs"] = f"{statistics.median(row['rankingMsMedian'] for row in rows):.1f}"
    macros["FuBudget"] = f"{freeze['answering']['budget']['characters']:,}"
    macros["FuFreezeCommit"] = freeze["base"]["commit"][:8]
    macros["FuLowEnd"] = pct(held["lowEnd"])
    macros["FuRuleMet"] = "met" if held["met"] else "not met"
    pilot = freeze["practicePilot"]["primary"]
    macros["FuPilotIndex"] = pct(pilot["decisionIndexByTheRule"]["correct"] / pilot["decisionIndexByTheRule"]["n"])
    macros["FuPilotWide"] = pct(pilot["firstStudyByTheGraderOnTheSame"]["rag-wide"]["correct"] / pilot["firstStudyByTheGraderOnTheSame"]["rag-wide"]["n"])
    macros["FuPilotN"] = str(pilot["questions"])
    macros.update(later)
    return "".join(["% Written by followup.py from the run's files. Do not edit by hand.\n", *(f"\\newcommand{{\\{name}}}{{{value}}}\n" for name, value in sorted(macros.items()))])


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("--freeze", required=True)
    parser.add_argument("--analysis", required=True)
    parser.add_argument("--report", required=True)
    parser.add_argument("--index", required=True)
    parser.add_argument("--ablation", required=True)
    parser.add_argument("--posthoc", required=True)
    parser.add_argument("--spend", required=True, help="the follow-up's spend, as its spend.py summed it")
    parser.add_argument("--spend-root", required=True, help="the folder of every run, for what the first study recorded")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    paths = (args.freeze, args.analysis, args.report, args.index, args.ablation, args.posthoc)
    freeze, analysis, report, index, ablation, posthoc = (json.load(open(path)) for path in paths)
    held = verdicts(freeze, analysis, report)
    later = {**later_numbers(ablation, posthoc), **spend_numbers(json.load(open(args.spend)), spend(args.spend_root)["total"])}
    made = {
        "followup-numbers.tex": numbers(freeze, analysis, report, index, held, later),
        "followup-main.tex": main_table(analysis, report),
        "followup-deciding.tex": deciding_table(freeze, analysis, held),
        "followup-kinds.tex": kinds_table(report),
        "followup-slices.tex": slices_table(analysis),
        "followup-reach.tex": reach_table(ablation),
        "followup-causes.tex": causes_table(posthoc),
    }
    for name, text in made.items():
        with open(os.path.join(args.out, name), "w") as f:
            f.write(text)
    print(json.dumps(held, indent=1))


if __name__ == "__main__":
    main()

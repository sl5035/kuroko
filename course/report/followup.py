"""Write the follow-up's numbers from the decision index's own files, so that no number is typed by hand.

usage: followup.py --freeze <freeze.json> --analysis <analysis.json> --report <report.json> --index <picks.summary.json>
           --ablation <ablation.json> --posthoc <posthoc.json> --spend <spend.json> --spend-root <dir> --out <dir>

The numbers the prose quotes are macros in <out>/followup-numbers.tex. Reads only, calls no model.
"""
import argparse
import json
import os
import statistics

from tables import cents, p_text, pct, points, seconds, spend

NEW = ("rag-deep", "decision-index")
BASELINE = "rag-wide"


def of(correct, n):
    return f"{correct} of {n}"


def ends(row):
    """The two ends of a comparison's interval; a comparison with no pair of answers has none."""
    return (row["interval"] or {}).get("low"), (row["interval"] or {}).get("high")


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


RANKINGS = ["chunk vectors", "chunk vectors, settled first", "chunk and sentence vectors", "chunk and sentence vectors, settled first"]


def not_shown(causes):
    return sum(count for cause, count in causes.items() if cause.startswith("not shown"))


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
    for name, key in zip(RANKINGS, ("Chunks", "ChunksSettled", "Sentences", "Used")):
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
    with open(os.path.join(args.out, "followup-numbers.tex"), "w") as f:
        f.write(numbers(freeze, analysis, report, index, held, later))
    print(json.dumps(held, indent=1))


if __name__ == "__main__":
    main()

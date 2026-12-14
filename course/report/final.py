"""Write the final test's numbers from the files kept in course/results/app-final-test, so that no number is typed by hand.

usage: final.py --result <course/results/app-final-test> --out <dir>

The numbers the prose quotes are macros in <out>/final-numbers.tex. Reads only, calls no model.
"""
import argparse
import gzip
import json
import os
import statistics

from tables import cents, pct, points

# The runs on the practice workspaces, each against the old app on the same 8, in the order they were made.
PRACTICE = [
    ("deeper-fill-first", "FillFirst"),
    ("deeper-fill", "Fill"),
    ("ranking-meaning", "RankMeaning"),
    ("ranking-keyword", "RankKeyword"),
    ("ranking-exact", "RankExact"),
    ("ranking-reserve", "RankReserve"),
    ("ranking", "Rank"),
    ("whole-stack", "Stack"),
]


def load(result, name):
    with open(os.path.join(result, name)) as f:
        return json.load(f)


def whole(n):
    return f"{n:,.0f}"


def slice_counts(analysis, key):
    """The questions, and the correct answers, of each value of one label."""
    for row in analysis["slices"]:
        if row["key"] == key:
            return {value["value"]: (value["questions"], value["versions"][0]["correct"]) for value in row["values"]}
    raise KeyError(key)


def practice_runs(result):
    folder = os.path.join(result, "practice")
    return [{"stem": stem, "key": key, "test": load(folder, f"{stem}-vs-baseline.json")} for stem, key in PRACTICE]


def spend_numbers(result, freeze):
    with open(os.path.join(result, "spend.jsonl")) as f:
        rows = [json.loads(line) for line in f if line.strip()]
    test = sum(row["usd"] for row in rows if row["what"].startswith("final "))
    total = sum(row["usd"] for row in rows)
    return {
        "FinSpendTest": f"{test:.2f}",
        "FinSpendBuild": f"{total:.2f}",
        "FinSpendBefore": f"{total - test:.2f}",
        "FinSpendCap": whole(freeze["money"]["cap"]),
    }


def answers_of(path):
    with gzip.open(path, "rt") as f:
        return [json.loads(line) for line in f if line.strip()]


def on_day_fix(result):
    """The fix for questions on who held a tracker item on a given day, run after the test on those questions alone."""
    folder = os.path.join(result, "on-day-fix")
    macros = {}
    for part, key in (("practice", "Practice"), ("test", "")):
        grades = answers_of(os.path.join(folder, part, "fixed.jsonl.grades.jsonl.gz"))
        macros[f"FinFix{key}N"] = str(len(grades))
        macros[f"FinFix{key}Right"] = str(sum(1 for grade in grades if grade["verdict"] == "correct"))
    fixed = answers_of(os.path.join(folder, "test", "fixed.jsonl.gz"))
    asked = {(answer["workspace"], answer["questionId"]) for answer in fixed}
    new = [answer for answer in answers_of(os.path.join(result, "new.jsonl.gz")) if (answer["workspace"], answer["questionId"]) in asked]
    macros["FinFixMedNew"] = f"{statistics.median(answer['ms'] for answer in new) / 1000:.1f}"
    macros["FinFixMedFixed"] = f"{statistics.median(answer['ms'] for answer in fixed) / 1000:.1f}"
    with open(os.path.join(folder, "test", "commit")) as f:
        macros["FinFixCommit"] = f.read().strip()[:8]
    with open(os.path.join(folder, "spend.jsonl")) as f:
        macros["FinFixSpend"] = f"{sum(json.loads(line)['usd'] for line in f if line.strip()):.2f}"
    return macros


def numbers(final, freeze, freeze_hash, new, old, runs, spent, fix):
    macros = {}
    first, last = final["seeds"]
    macros["FinSeedFirst"], macros["FinSeedLast"] = str(first), str(last)
    macros["FinWorkspaces"] = str(last - first + 1)
    macros["FinPerWorkspace"] = str(final["questions"]["all"] // (last - first + 1))
    macros["FinPrimaryN"] = str(final["questions"]["primary"])
    bar, lead, harm, time = final["bar"], final["lead"], final["noHarm"], final["time"]
    macros["FinCorrectNew"], macros["FinCorrectOld"] = str(bar["correct"]), str(lead["old"])
    macros["FinAccNew"], macros["FinAccOld"] = pct(bar["accuracy"]), pct(lead["old"] / lead["n"])
    macros["FinWilsonLow"], macros["FinOverLow"] = pct(bar["wilson"]["low"]), pct(bar["overWorkspaces"]["low"])
    macros["FinLowEnd"] = pct(bar["low"])
    macros["FinLeadDiff"] = points(lead["difference"])
    macros["FinLeadWins"], macros["FinLeadLosses"] = str(lead["wins"]), str(lead["losses"])
    mantissa, exponent = f"{lead['p']:.1e}".split("e")
    macros["FinLeadP"] = f"{mantissa} \\times 10^{{{int(exponent)}}}"
    macros["FinHarmN"] = str(harm["n"])
    macros["FinHarmFirst"], macros["FinHarmSecond"] = str(harm["new"]), str(harm["old"])
    macros["FinHarmDiff"], macros["FinHarmLow"] = points(harm["difference"]), points(harm["low"])
    macros["FinMedNew"], macros["FinMedOld"] = whole(time["newMedianMs"]), whole(time["oldMedianMs"])
    macros["FinMedSlower"] = whole(time["newMedianMs"] - time["oldMedianMs"])
    macros["FinPNew"], macros["FinPOld"] = whole(time["newP95Ms"]), whole(time["oldP95Ms"])
    macros["FinChangedN"] = str(final["reported"]["byKind"]["changed"]["n"])
    macros["FinRuleNew"] = pct(new["accuracy"][0]["rule"]["primary"]["accuracy"])
    macros["FinRuleOld"] = pct(old["accuracy"][0]["rule"]["primary"]["accuracy"])
    for side, analysis in (("New", new), ("Old", old)):
        outcomes = analysis["outcomes"][0]
        macros[f"FinOutdatedShare{side}"] = pct(outcomes["outdated"]["changed"]["share"])
        macros[f"FinNotRecorded{side}"] = str(outcomes["counts"]["not_recorded"])
        n, right = slice_counts(analysis, "asks")["tracker-on-day"]
        macros["FinOnDayN"], macros[f"FinOnDay{side}"] = str(n), str(right)
        places = slice_counts(analysis, "lastChangePlace")
        for value, key in (("chat", "Chat"), ("meeting", "Meeting"), ("document", "Document")):
            n, right = places[value]
            macros[f"Fin{key}{side}"] = pct(right / n)
        n, right = slice_counts(analysis, "staleContainer")["true"]
        macros[f"FinStale{side}"] = pct(right / n)
    money, prepare = final["reported"]["money"], final["reported"]["prepare"]
    macros["FinCostNew"], macros["FinCostOld"] = cents(money["new"]["meanUsd"]), cents(money["old"]["meanUsd"])
    macros["FinCostTimes"] = f"{money['new']['meanUsd'] / money['old']['meanUsd']:.1f}"
    macros["FinTokensNew"], macros["FinTokensOld"] = whole(money["new"]["meanInputTokens"]), whole(money["old"]["meanInputTokens"])
    macros["FinFromRecordNew"], macros["FinFromRecordOld"] = str(money["new"]["fromRecord"]), str(money["old"]["fromRecord"])
    macros["FinPrepUsdNew"], macros["FinPrepUsdOld"] = f"{prepare['new']['meanUsd']:.2f}", f"{prepare['old']['meanUsd']:.2f}"
    macros["FinPrepMinNew"] = f"{prepare['new']['meanSeconds'] / 60:.0f}"
    macros["FinPrepMinOld"] = f"{prepare['old']['meanSeconds'] / 60:.0f}"
    macros["FinOldCommit"], macros["FinNewCommit"] = freeze["old"]["commit"][:8], freeze["new"]["commit"][:8]
    macros["FinFreezeHash"] = freeze_hash[:12]
    base = runs[0]["test"]
    macros["FinPracticeWorkspaces"] = str(base["seeds"][1] - base["seeds"][0] + 1)
    macros["FinPracticeN"] = str(base["bar"]["n"])
    macros["FinPracticeBaseAcc"] = pct(base["lead"]["old"] / base["lead"]["n"])
    rankings = [run for run in runs if run["stem"].startswith("ranking")]
    macros["FinRankingsTried"] = str(len(rankings))
    macros["FinRankingsMet"] = str(sum(1 for run in rankings if run["test"]["ruleMet"]))
    for run in runs:
        if run["key"] in ("Fill", "Rank", "Stack"):
            macros[f"FinPractice{run['key']}Acc"] = pct(run["test"]["bar"]["accuracy"])
    macros.update(spent)
    macros.update(fix)
    return "".join(["% Written by final.py from the final test's files. Do not edit by hand.\n", *(f"\\newcommand{{\\{name}}}{{{value}}}\n" for name, value in sorted(macros.items()))])


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("--result", required=True, help="the folder of the final test's files")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    final, freeze = load(args.result, "final-test.json"), load(args.result, "freeze.json")
    new, old = load(args.result, "analysis-new.json"), load(args.result, "analysis-old.json")
    with open(os.path.join(args.result, "freeze.sha256")) as f:
        freeze_hash = f.read().split()[0]
    runs = practice_runs(args.result)
    with open(os.path.join(args.out, "final-numbers.tex"), "w") as f:
        f.write(numbers(final, freeze, freeze_hash, new, old, runs, spend_numbers(args.result, freeze), on_day_fix(args.result)))
    print(json.dumps({"ruleMet": final["ruleMet"], "written": ["final-numbers.tex"]}, indent=1))


if __name__ == "__main__":
    main()

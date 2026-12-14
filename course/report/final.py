"""Write the final test's tables and numbers from the files kept in course/results/app-final-test, so that no number is typed by hand.

usage: final.py --result <course/results/app-final-test> --out <dir>

The tables are whole LaTeX floats in <out>/final-<name>.tex, and the numbers the prose quotes are macros in <out>/final-numbers.tex.
Reads only, calls no model.
"""
import argparse
import json
import os

from tables import cents, p_text, pct, points

# The runs on the practice workspaces, each against the old app on the same 8, in the order they were made.
PRACTICE = [
    ("deeper-fill-first", "Deeper fill, first version", "FillFirst"),
    ("deeper-fill", "Deeper fill, after its review", "Fill"),
    ("ranking-meaning", "Ranked by notes, dense retrieval alone", "RankMeaning"),
    ("ranking-keyword", "Keyword search fused in, fewer candidates", "RankKeyword"),
    ("ranking-exact", "Keyword search fused in, ranked exactly", "RankExact"),
    ("ranking-reserve", "As above, the plain search's first 3 kept", "RankReserve"),
    ("ranking", "As above, hits found by dense retrieval alone shown", "Rank"),
    ("whole-stack", "All four changes", "Stack"),
]
KINDS = [
    ("changed", "A fact that changed"),
    ("history", "A fact's history"),
    ("unchanged", "A fact that never changed"),
    ("unanswerable", "Not in the sources"),
]
ASKS = [
    ("value-now", "Value now, changed or not"),
    ("tracker-now", "Tracker value now"),
    ("changed-when", "When it changed"),
    ("value-before", "Value before the change"),
    ("tracker-before", "Tracker value before"),
    ("tracker-on-day", "Tracker value on a day"),
    ("tracker-unchanged", "Unchanged tracker value"),
    ("unanswerable", "Not in the sources"),
]
SLICES = [
    ("Where the last change was told", "lastChangePlace", [("chat", "Chat"), ("meeting", "Meeting"), ("document", "Document")]),
    ("How it was worded", "lastChangeWording", [("same", "In the first statement's words"), ("other", "In other words"), ("reference", "By reference only")]),
    ("The document saved again after the change", "staleContainer", [("true", "Yes"), ("false", "No (control)")]),
]


def load(result, name):
    with open(os.path.join(result, name)) as f:
        return json.load(f)


def whole(n):
    return f"{n:,.0f}"


def of(correct, n):
    return f"{whole(correct)} ({pct(correct / n)}\\%)"


def slice_counts(analysis, key):
    """The questions, and the correct answers, of each value of one label."""
    for row in analysis["slices"]:
        if row["key"] == key:
            return {value["value"]: (value["questions"], value["versions"][0]["correct"]) for value in row["values"]}
    raise KeyError(key)


def practice_runs(result):
    folder = os.path.join(result, "practice")
    runs = []
    for stem, label, key in PRACTICE:
        test = load(folder, f"{stem}-vs-baseline.json")
        meta = load(folder, f"{stem}.meta.json")
        runs.append({"stem": stem, "label": label, "key": key, "test": test, "commit": meta["commit"][:8]})
    return runs, load(folder, "baseline.meta.json")["commit"][:8]


def failed_conditions(test):
    names = [("bar", test["bar"]["met"]), ("lead", test["lead"]["met"]), ("harm", test["noHarm"]["met"]), ("time", test["time"]["met"])]
    failed = [name for name, met in names if not met]
    return "none" if not failed else ", ".join(failed)


def rule_table(final, freeze):
    bar, lead, harm, time = final["bar"], final["lead"], final["noHarm"], final["time"]
    yes = lambda value: "Yes" if value else "No"
    rows = [
        f"1. Bar & At least 85\\% of the {bar['n']} primary questions, and the lower bound of the 95\\% interval at least 80\\% & "
        f"{pct(bar['accuracy'])}\\%, lower bound {pct(bar['low'])}\\% & {yes(bar['met'])} \\\\",
        f"2. Lead & At least 20 points over the old app, exact McNemar $p<0.05$ & {points(lead['difference'])} points, "
        f"{lead['wins']} won and {lead['losses']} lost, $p$ {p_text(lead['p'])} & {yes(lead['met'])} \\\\",
        f"3. No harm & On the {harm['n']} questions about a fact that never changed or is not in the sources, the lower bound of the paired "
        f"difference's 95\\% interval at least $-$2 points & {points(harm['difference'])} points ({harm['new']} against {harm['old']}), "
        f"lower bound {points(harm['low'])} & {yes(harm['met'])} \\\\",
        f"4. Time & Median at most 300\\,ms over the old app's, 95th percentile at most 8,000\\,ms & median {whole(time['newMedianMs'])} "
        f"against {whole(time['oldMedianMs'])}\\,ms, 95th percentile {whole(time['newP95Ms'])}\\,ms & {yes(time['met'])} \\\\",
        "\\midrule",
        f"\\multicolumn{{3}}{{@{{}}l}}{{\\textbf{{Rule met}}}} & \\textbf{{{yes(final['ruleMet'])}}} \\\\",
    ]
    return "\n".join(
        [
            "\\begin{table*}[t]",
            "\\caption{The final test's rule, fixed in its freeze before any of the "
            f"{final['seeds'][1] - final['seeds'][0] + 1} workspaces existed, and how the new app met it. An answer counts as right only when "
            "it ended with no error and the LLM judge called it correct. Each lower bound is the lower of two intervals: Wilson's and a bootstrap "
            f"over workspaces for the bar, a bootstrap over workspaces and a paired Wald interval for the harm check, with "
            f"{whole(freeze['rule']['bootstrap']['resamples'])} resamples.}}",
            "\\label{tab:final-rule}",
            "\\small",
            "\\begin{tabularx}{\\textwidth}{@{}p{0.1\\textwidth}LLc@{}}",
            "\\toprule",
            "Condition & Required & New app & Met \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table*}",
            "",
        ]
    )


def main_table(final, new, old):
    reported, money, prepare = final["reported"], final["reported"]["money"], final["reported"]["prepare"]
    grader = lambda analysis: analysis["accuracy"][0]["grader"]["primary"]
    rule = lambda analysis: analysis["accuracy"][0]["rule"]["primary"]
    counts = lambda analysis: analysis["outcomes"][0]["counts"]
    interval = lambda acc: f"[{pct(acc['interval']['low'])}, {pct(acc['interval']['high'])}]"
    every = reported["everyQuestion"]
    rows = [
        f"Primary, the rule's & {grader(new)['n']} & {of(grader(new)['correct'], grader(new)['n'])} & {of(grader(old)['correct'], grader(old)['n'])} \\\\",
        f"\\quad Wilson 95\\% interval & & {interval(grader(new))} & {interval(grader(old))} \\\\",
        f"\\quad by the string-match scorer & {rule(new)['n']} & {of(rule(new)['correct'], rule(new)['n'])} & {of(rule(old)['correct'], rule(old)['n'])} \\\\",
        f"Every question & {whole(every['n'])} & {of(every['new'], every['n'])} & {of(every['old'], every['n'])} \\\\",
    ]
    for kind, label in KINDS:
        row = reported["byKind"][kind]
        rows.append(f"\\quad {label} & {row['n']} & {of(row['new'], row['n'])} & {of(row['old'], row['n'])} \\\\")
    rows += [
        "\\midrule",
        "\\multicolumn{4}{@{}l}{\\emph{Wrong answers of every question, by the string-match scorer's kind}} \\\\",
        f"\\quad Gave an older value & & {counts(new)['outdated']} & {counts(old)['outdated']} \\\\",
        f"\\quad Said not recorded, though it was & & {counts(new)['not_recorded']} & {counts(old)['not_recorded']} \\\\",
        f"\\quad Other wrong & & {counts(new)['wrong']} & {counts(old)['wrong']} \\\\",
        f"\\quad Made up & & {counts(new)['made_up']} & {counts(old)['made_up']} \\\\",
        "\\midrule",
        f"Median answer (ms) & & {whole(final['time']['newMedianMs'])} & {whole(final['time']['oldMedianMs'])} \\\\",
        f"95th percentile (ms) & & {whole(final['time']['newP95Ms'])} & {whole(final['time']['oldP95Ms'])} \\\\",
        f"Input tokens an answer & & {whole(money['new']['meanInputTokens'])} & {whole(money['old']['meanInputTokens'])} \\\\",
        f"Cost an answer (cents) & & {cents(money['new']['meanUsd'])} & {cents(money['old']['meanUsd'])} \\\\",
        f"Answered from the record, no model & & {money['new']['fromRecord']} & {money['old']['fromRecord']} \\\\",
        f"Preparing a workspace (\\$) & & {prepare['new']['meanUsd']:.2f} & {prepare['old']['meanUsd']:.2f} \\\\",
        f"Preparing a workspace (minutes) & & {prepare['new']['meanSeconds'] / 60:.1f} & {prepare['old']['meanSeconds'] / 60:.1f} \\\\",
    ]
    return "\n".join(
        [
            "\\begin{table}[t]",
            "\\caption{The new app against the old one on the "
            f"{final['seeds'][1] - final['seeds'][0] + 1} new workspaces. Right answers by the LLM judge, with Wilson 95\\% intervals for "
            "the primary questions, and by the string-match scorer, which accepts an answer that holds the gold value anywhere. Times are of the "
            "search and the answer together. Preparing is the mean of a workspace's ingest and notes, by wall clock.}",
            "\\label{tab:final-main}",
            "\\small",
            "\\begin{tabularx}{\\columnwidth}{@{}Lrll@{}}",
            "\\toprule",
            "Questions & $n$ & New app & Old app \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table}",
            "",
        ]
    )


def practice_table(runs, baseline_commit):
    first = runs[0]["test"]
    lead_old = first["lead"]["old"]
    harm_old = first["noHarm"]["old"]
    rows = [
        f"The old app & \\texttt{{{baseline_commit}}} & {of(lead_old, first['lead']['n'])} & & & {harm_old} & & "
        f"{whole(first['time']['oldMedianMs'])} & \\\\",
        "\\midrule",
    ]
    for run in runs:
        test = run["test"]
        if run["stem"] == "ranking-meaning":
            rows.append("\\midrule")
        if run["stem"] == "whole-stack":
            rows.append("\\midrule")
        rows.append(
            f"{run['label']} & \\texttt{{{run['commit']}}} & {of(test['bar']['correct'], test['bar']['n'])} & {pct(test['bar']['low'])} & "
            f"{points(test['lead']['difference'])} ({test['lead']['wins']} / {test['lead']['losses']}) & {test['noHarm']['new']} & "
            f"{points(test['noHarm']['low'])} & {whole(test['time']['newMedianMs'])} & {failed_conditions(test)} \\\\"
        )
    return "\n".join(
        [
            "\\begin{table*}[t]",
            "\\caption{Every run of the app on the "
            f"{len(range(first['seeds'][0], first['seeds'][1] + 1))} practice workspaces, each against the old app on the same "
            f"{first['bar']['n']} primary questions and {first['noHarm']['n']} questions of the harm set, read by the final test's own "
            "script. The deeper fill came first, then the rankings by notes on top of it, in the order they were tried. The last ranking "
            "was kept, and the whole app was run once more before the freeze. Won / lost count the questions only the new run, or only "
            "the old app, answered correctly. Primary and harm set count right answers. Lower bound is the bar's, in percent, and harm bound the "
            "harm check's, in points. Failed names the rule's conditions a run did not meet.}",
            "\\label{tab:final-practice}",
            "\\small",
            "\\begin{tabularx}{\\textwidth}{@{}Lcrrrrrrl@{}}",
            "\\toprule",
            "Run & Commit & Primary & Lower bound & Lead (won / lost) & Harm set & Harm bound & Median ms & Failed \\\\",
            "\\midrule",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table*}",
            "",
        ]
    )


def asks_table(new, old):
    rows = []
    new_asks, old_asks = slice_counts(new, "asks"), slice_counts(old, "asks")
    for value, label in ASKS:
        n, right = new_asks[value]
        rows.append(f"\\quad {label} & {n} & {pct(right / n)} & {pct(old_asks[value][1] / n)} & {points((right - old_asks[value][1]) / n)} \\\\")
    for title, key, values in SLICES:
        new_slice, old_slice = slice_counts(new, key), slice_counts(old, key)
        rows.append(f"\\multicolumn{{5}}{{@{{}}l}}{{\\emph{{{title}}}}} \\\\")
        for value, label in values:
            n, right = new_slice[value]
            rows.append(f"\\quad {label} & {n} & {pct(right / n)} & {pct(old_slice[value][1] / n)} & {points((right - old_slice[value][1]) / n)} \\\\")
    return "\n".join(
        [
            "\\begin{table}[!h]",
            "\\caption{The final test by what a question asks, and by how the last change of its fact was told. Right answers in percent "
            "by the LLM judge, and the difference in points. The slices of the change hold every question about a fact that changed, "
            "primary or history. None of these rows decides, and they carry no interval.}",
            "\\label{tab:final-asks}",
            "\\small",
            "\\begin{tabularx}{\\columnwidth}{@{}Lcccc@{}}",
            "\\toprule",
            "Questions & $n$ & New app & Old app & Difference \\\\",
            "\\midrule",
            "\\multicolumn{5}{@{}l}{\\emph{What the question asks}} \\\\",
            *rows,
            "\\bottomrule",
            "\\end{tabularx}",
            "\\end{table}",
            "",
        ]
    )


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


def numbers(final, freeze, freeze_hash, new, old, runs, spent):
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
    runs, baseline_commit = practice_runs(args.result)
    made = {
        "final-numbers.tex": numbers(final, freeze, freeze_hash, new, old, runs, spend_numbers(args.result, freeze)),
        "final-rule.tex": rule_table(final, freeze),
        "final-main.tex": main_table(final, new, old),
        "final-practice.tex": practice_table(runs, baseline_commit),
        "final-asks.tex": asks_table(new, old),
    }
    for name, text in made.items():
        with open(os.path.join(args.out, name), "w") as f:
            f.write(text)
    print(json.dumps({"ruleMet": final["ruleMet"], "written": sorted(made)}, indent=1))


if __name__ == "__main__":
    main()

"""Write the fresh comparison's tables and numbers from its own files, so that no number is typed by hand.

usage: fresh.py --result <course/results/fresh-comparison> --out <dir>

The result folder holds the freeze, the analysis, the reading measure, the causes of wrong answers, the index's summary, what each
data folder's preparation cost and the record of spend. The tables are whole LaTeX floats in <out>/fresh-<name>.tex, the chart is
<out>/fresh-chart.tex, and the numbers the prose quotes are macros in <out>/fresh-numbers.tex. Reads only, calls no model.
"""
import argparse
import json
import os

from tables import Analysis, camel, cents, comparison_macros, float_table, p_text, pct, pct_ci, points, ratio, reading_macros, reading_rows, seconds

# The run's names, and the shorter names the report gives the same systems.
REPORT_NAMES = {"rag-new": "rag", "timeline-full": "timeline", "wide-full": "timeline-wide"}
BASELINES = ["rag-new", "rag-lines", "rag-wide", "read-all"]
METHODS = ["timeline-full", "wide-full", "decision-index"]
VERSIONS = BASELINES + METHODS
# The systems the freeze compared slice by slice on the primary questions.
SLICE_VERSIONS = ["rag-new", "rag-lines", "rag-wide", "timeline-full", "decision-index"]
SLICES = [
    ("Document saved again after the change", "staleContainer", [("true", "Yes"), ("false", "No (control)")]),
    ("Later look-alike line", "lookAlike", [("none", "None"), ("echo", "Echo of the old value"), ("proposal", "Proposal not taken up"), ("narrower", "Narrower case")]),
    ("Newest statement among the top 8 hits", "newestShown", [("yes", "Yes"), ("no", "No")]),
    ("Where the last change was told", "lastChangePlace", [("chat", "Chat"), ("meeting", "Meeting"), ("document", "Document edit")]),
    ("How the last change was worded", "lastChangeWording", [("same", "As the first statement"), ("other", "Paraphrased"), ("reference", "By reference only")]),
]
ASKS = [
    ("value-now", "Decision's value now"),
    ("tracker-now", "Tracker value now"),
    ("value-before", "Decision's value before its last change"),
    ("changed-when", "When a decision changed"),
    ("tracker-before", "Tracker value before its change"),
    ("tracker-on-day", "Tracker value on a given day"),
    ("tracker-unchanged", "Tracker value that never changed"),
    ("unanswerable", "Not in the sources"),
]
CAUSE_ROWS = [
    ("Newest statement not shown", ("not shown", "not among the hits")),
    ("Shown, old value given", ("old value",)),
    ("Said not recorded", ("not recorded",)),
    ("Other", ("other",)),
    ("Failed", ("error",)),
]
# A comparison's lead counts at 5 points, and a check of no harm holds while its interval's low end is at or above -2 points.
LEAD = 0.05
HARM_FLOOR = -0.02
TIME_LIMIT_MS = 300
WORDS = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"]
# Where each label sits against its point, so that the three systems near 1.1 s and 54% do not run into one another.
CHART_ANCHORS = {"rag-new": "north east", "rag-lines": "south east", "rag-wide": "east", "timeline-full": "west", "decision-index": "south west"}
CHART_TICKS = [500, 700, 1000, 1500, 2000, 3000, 5000, 7000, 10000]


def name(version):
    return REPORT_NAMES.get(version, version)


def sys_name(version):
    return f"\\sys{{{name(version)}}}"


def head_name(version):
    """A version's name for a narrow column head, broken after its first hyphen."""
    first, _, rest = name(version).partition("-")
    return f"\\sys{{{first}-}}\\newline\\sys{{{rest}}}" if rest else f"\\sys{{{first}}}"


def load(result, *parts):
    with open(os.path.join(result, *parts)) as f:
        return json.load(f)


def held(ok):
    return "Yes" if ok else "No"


def interval_text(c):
    return f"{points(c['difference'])} [{points(c['interval']['low'])}, {points(c['interval']['high'])}]"


def lead_holds(c):
    return c["difference"] is not None and c["difference"] >= LEAD and c["holmP"] is not None and c["holmP"] < 0.05


def harm_holds(c):
    return c["interval"]["low"] is not None and c["interval"]["low"] >= HARM_FLOOR - 1e-9


def slower_ms(a, first, second):
    return a.time[first]["medianMs"] - a.time[second]["medianMs"]


def verdicts(a, freeze):
    """The freeze's two verdicts, each with the conditions it rests on."""
    c = a.comparisons
    out = {}
    for key, first, second, leads, harms in (
        ("index", "decision-index", "rag-wide", ["decision-index,rag-wide@primary", "decision-index,timeline-full@primary"], freeze["noHarm"][:2]),
        ("timeline", "timeline-full", "rag-new", ["timeline-full,rag-new@primary"], freeze["noHarm"][2:]),
    ):
        slower = slower_ms(a, first, second)
        conditions = [(n, lead_holds(c[n])) for n in leads] + [(n, harm_holds(c[n])) for n in harms] + [("time", slower <= TIME_LIMIT_MS)]
        out[key] = {"first": first, "second": second, "slowerMs": slower, "conditions": conditions, "met": all(ok for _, ok in conditions)}
    return out


def ingest_costs(result, a):
    """Model dollars to prepare one workspace for each system, from the run's prepare and index records."""
    homes = load(result, "prepared.json")
    count = len(homes["homes"])
    embed = sum(h["embeddingUsd"] for h in homes["homes"]) / count
    extract = sum(h["costUsd"] - h["embeddingUsd"] for h in homes["homes"]) / count
    index = load(result, "picks.summary.json")
    notes = sum(w["notesUsd"] + w["embeddingUsdNow"] for w in index["workspaces"]) / len(index["workspaces"])
    return {
        "rag-new": embed,
        "rag-lines": embed,
        "rag-wide": embed,
        "read-all": 0.0,
        "timeline-full": embed + extract,
        "wide-full": embed + extract,
        "decision-index": embed + notes,
        "_embed": embed,
        "_extract": extract,
        "_notes": notes,
        "_extractSeconds": sum(h["seconds"] for h in homes["homes"]) / count,
        "_notesSeconds": sum(w["readingSeconds"] for w in index["workspaces"]) / len(index["workspaces"]),
    }


def main_table(a, costs):
    rows = []
    for group, versions in (("Baselines", BASELINES), ("Our methods", METHODS)):
        rows.append(f"\\multicolumn{{8}}{{@{{}}l}}{{\\emph{{{group}}}}} \\\\")
        for v in versions:
            t = a.time[v]
            rows.append(
                [
                    sys_name(v),
                    pct_ci(a.primary(v)),
                    pct(a.outdated_changed(v)),
                    pct(a.harm_share(v)),
                    pct(a.kind(v, "history")["accuracy"]),
                    seconds(t["medianMs"]),
                    cents(t["meanUsd"]),
                    f"{100 * costs[v]:.1f}",
                ]
            )
    caption = (
        f"Every system on the {a.workspaces} fresh workspaces, answered by GPT-6.2 Sol at low effort and judged by Claude Sonnet 5.5. "
        f"Correct answers on the {a.primary('rag-wide')['n']} primary questions in percent, with Wilson 95\\% intervals. Outdated is the "
        "share of answers to a changed fact that gave a replaced value. History covers the questions about a value before its change, "
        "when it changed and a tracker's value on a day. Time runs from the question to the end of the answer. Ingest is what the models "
        "cost to prepare one workspace for the system."
    )
    header = [
        "System",
        "Primary, correct",
        "Changed facts, outdated",
        "Unchanged and unanswer\\-able, correct",
        "History, correct",
        "Median time (s)",
        "Cost per answer (cents)",
        "Ingest per workspace (cents)",
    ]
    return float_table("table*", "tab:fresh-main", caption, "@{}lp{0.15\\textwidth}CCCCCC@{}", header, rows)


SCOPES = {
    "primary": "Primary",
    "primary, staleContainer=true": "Primary, document saved again",
    "kind!=changed, kind!=history": "Unchanged and unanswerable",
    "kind=history": "History",
}


# The freeze's words for each check of no harm, in the order of its noHarm list.
HARM_PREDICTIONS = [
    "decision-index no harm, unchanged and unanswerable",
    "decision-index no harm, history",
    "timeline-full no harm, both",
    "timeline-full no harm, both",
]


def predicted(said):
    return "Yes" if said.startswith("holds") else "Unsure" if said.startswith("unsure") else "No"


def deciding_table(a, freeze, verdict):
    rows = []
    for i, n in enumerate(freeze["deciding"], 1):
        c = a.comparisons[n]
        rows.append(
            [
                str(i),
                f"{sys_name(c['first'])} vs {sys_name(c['second'])}",
                SCOPES.get(c["scope"], c["scope"]),
                f"{c['firstOnly']} / {c['secondOnly']}",
                interval_text(c),
                p_text(c["holmP"]),
                predicted(freeze["predictions"][n]),
                held(lead_holds(c)),
            ]
        )
    rows.append("\\midrule")
    rows.append("\\multicolumn{8}{@{}l}{\\emph{Checks of no harm: the interval's low end at or above $-$2 points}} \\\\")
    for n, said in zip(freeze["noHarm"], HARM_PREDICTIONS):
        c = a.comparisons[n]
        guess = predicted(freeze["predictions"][said])
        rows.append(["", f"{sys_name(c['first'])} vs {sys_name(c['second'])}", SCOPES.get(c["scope"], c["scope"]), f"{c['firstOnly']} / {c['secondOnly']}", interval_text(c), "", guess, held(harm_holds(c))])
    rows.append("\\midrule")
    for key, said, words in (("index", "verdict 1", "The decision index is better than both"), ("timeline", "verdict 2", "The fact timeline is better than plain RAG")):
        v = verdict[key]
        slower = f"{v['slowerMs']:+.0f}\\,ms".replace("-", "$-$")
        rows.append(
            f"\\multicolumn{{4}}{{@{{}}l}}{{Median time, {sys_name(v['first'])} against {sys_name(v['second'])}}} & {slower} & & & {held(v['slowerMs'] <= TIME_LIMIT_MS)} \\\\"
        )
        rows.append(f"\\multicolumn{{4}}{{@{{}}l}}{{\\textbf{{Verdict: {words}}}}} & & & {predicted(freeze['predictions'][said])} & \\textbf{{{held(v['met'])}}} \\\\")
    caption = (
        "The six deciding comparisons, the four checks of no harm (non-inferiority checks) and the two verdicts, all fixed in the freeze "
        "before the workspaces existed. Differences are in points on the same questions, positive when the first system is ahead, with "
        "95\\% bootstrap intervals over workspaces. Wins / losses count the questions only the first, or only the second, answered "
        "correctly, which are the discordant pairs. A "
        "deciding comparison holds when the first system leads by at least 5 points with Holm $p<0.05$. Predicted is what we wrote "
        "down before the run. The index's median time leaves out embedding the question and ranking the chunks, which a script did "
        "before the run."
    )
    header = ["\\#", "Compared", "Questions", "Wins / losses", "Difference", "Holm $p$", "Predicted", "Held"]
    ragged = ">{\\raggedright\\arraybackslash}"
    columns = f"@{{}}l{ragged}p{{0.25\\textwidth}}{ragged}p{{0.17\\textwidth}}cp{{0.16\\textwidth}}CCC@{{}}"
    return float_table("table*", "tab:fresh-deciding", caption, columns, header, rows)


def primary_slice(a, key, value, version):
    """A system's correct share of the primary questions in one slice, read from a comparison the freeze listed; None if none did."""
    for name, c in a.comparisons.items():
        if name.endswith(f"@primary@{key}={value}") and version in (c["first"], c["second"]) and c["n"]:
            correct = c["firstCorrect"] if version == c["first"] else c["secondCorrect"]
            return {"n": c["n"], "correct": correct, "accuracy": correct / c["n"]}
    return None


def slices_table(a):
    rows = []
    for label, key, values in SLICES:
        rows.append(f"\\multicolumn{{{len(SLICE_VERSIONS) + 2}}}{{@{{}}l}}{{\\emph{{{label}}}}} \\\\")
        for value, words in values:
            cells = [primary_slice(a, key, value, v) for v in SLICE_VERSIONS]
            n = next((c["n"] for c in cells if c), 0)
            rows.append([f"\\quad {words}", str(n), *(pct(c["accuracy"], 0) if c else "n/a" for c in cells)])
    caption = (
        "Correct answers to the primary questions in percent, by the labels the generator gives each question, for the five systems "
        "the freeze compared in these slices. The look-alike, the place and the wording are those of the decision's last change. "
        "Top 8 hits are the plain search's first eight, which every system's search starts from."
    )
    header = ["Slice", "$n$", *(head_name(v) for v in SLICE_VERSIONS)]
    return float_table("table*", "tab:fresh-slices", caption, "@{}lc" + "C" * len(SLICE_VERSIONS) + "@{}", header, rows, placement="t")


def asks_table(a):
    rows = []
    for value, words in ASKS:
        cells = [a.slice_accuracy("asks", value, v) for v in VERSIONS]
        n = next((c["n"] for c in cells if c), 0)
        rows.append([words, str(n), *(pct(c["accuracy"], 0) if c and c["n"] else "n/a" for c in cells)])
    caption = "Correct answers in percent to every kind of question, all workspaces. Each workspace has 84 questions."
    header = ["Question asks for", "$n$", *(head_name(v) for v in VERSIONS)]
    return float_table("table*", "tab:fresh-asks", caption, "@{}lc" + "C" * len(VERSIONS) + "@{}", header, rows, placement="!h")


def causes_table(causes):
    counts = causes["counts"]
    rows = []
    for label, keys in CAUSE_ROWS:
        rows.append([label, *(str(sum(counts[v][k] for k in keys)) for v in VERSIONS)])
    rows.append("\\midrule")
    rows.append(["All wrong", *(str(counts[v]["wrong"]) for v in VERSIONS)])
    rows.append(["Newest statement shown (\\%)", *(pct(counts[v]["newestShown"] / counts[v]["newestKnown"], 0) for v in VERSIONS)])
    caption = (
        "Why the wrong answers to the primary questions were wrong. Each wrong answer counts once, under the first row that fits. Not "
        "shown means the newest statement of the gold answer was not in what the system was shown. For \\sys{timeline} and "
        "\\sys{timeline-wide} this counts only the search hits, and their records may have held the statement. The last row is the "
        "share of all primary questions whose newest statement was shown."
    )
    header = ["Cause", *(head_name(v) for v in VERSIONS)]
    return float_table("table*", "tab:fresh-causes", caption, "@{}l" + "C" * len(VERSIONS) + "@{}", header, rows, placement="t")


def reading_table(reading, costs):
    on = reading["pooled"]["on"]
    rows = [[words, ratio(entry)] for words, entry in reading_rows(on)]
    rows.append(["Look-alike lines read as a decision", ratio(on["lookAlikes"]["all"]["lines"])])
    for kind, words in (("echo", "echo of the old value"), ("proposal", "proposal not taken up"), ("narrower", "narrower case")):
        rows.append([f"\\quad {words}", ratio(on["lookAlikes"]["byKind"][kind]["lines"])])
    rows.append(["Linking precision", ratio(on["linking"]["precision"])])
    rows.append(["Linking recall", ratio(on["linking"]["recall"])])
    rows.append("\\midrule")
    rows.append(["Extraction per workspace (\\$, model calls)", f"{costs['_extract']:.2f}"])
    rows.append(["Notes per workspace (\\$, model calls)", f"{costs['_notes']:.2f}"])
    caption = (
        "How well the fact timeline's extraction read the fresh workspaces, measured against the generator's truth, with 95\\% "
        "intervals. A statement counts as read when the extractor kept it on the right key with the right value."
    )
    return float_table("table", "tab:fresh-reading", caption, "@{}Ll@{}", ["Measure", "Value"], rows, width="\\columnwidth", placement="!h")


def chart(a):
    points_ = [(v, a.primary(v), a.time[v]["medianMs"]) for v in VERSIONS]

    # Wilson intervals are not symmetric about the accuracy, so each bar's two halves are drawn apart.
    def coords(series):
        return "\n".join(
            f"      ({ms:.0f}, {100 * p['accuracy']:.1f}) += (0, {100 * (p['interval']['high'] - p['accuracy']):.1f})"
            f" -= (0, {100 * (p['accuracy'] - p['interval']['low']):.1f})"
            for _, p, ms in series
        )

    baselines = [x for x in points_ if x[0] in BASELINES]
    methods = [x for x in points_ if x[0] in METHODS]
    labels = "".join(
        f"    \\node[font=\\tiny, inner sep=4pt, anchor={CHART_ANCHORS.get(v, 'west')}] "
        f"at (axis cs:{ms:.0f},{100 * p['accuracy']:.1f}) {{{name(v)}}};\n"
        for v, p, ms in points_
    )
    times = [ms for _, _, ms in points_]
    ticks = ",".join(str(t) for t in CHART_TICKS if min(times) / 1.3 <= t <= max(times) * 1.3)
    # More room on the right than the left, so that a label to the right of the slowest point stays inside the frame.
    xmin, xmax = min(times) / 1.1, max(times) * 1.3
    return f"""\\begin{{tikzpicture}}
  \\begin{{axis}}[
    width=\\columnwidth, height=6.5cm, xmode=log, log ticks with fixed point, xtick={{{ticks}}},
    xlabel={{Median time to answer (ms, log scale)}}, ylabel={{Primary questions correct (\\%)}},
    legend pos=south east, legend style={{font=\\scriptsize}}, tick label style={{font=\\scriptsize}},
    xmin={xmin:.0f}, xmax={xmax:.0f}, clip=false]
    \\addplot+[only marks, mark=*, error bars/.cd, y dir=both, y explicit] coordinates {{
{coords(baselines)}
    }};
    \\addlegendentry{{Baselines}}
    \\addplot+[only marks, mark=square*, error bars/.cd, y dir=both, y explicit] coordinates {{
{coords(methods)}
    }};
    \\addlegendentry{{Our methods}}
{labels}  \\end{{axis}}
\\end{{tikzpicture}}
"""


def numbers(a, freeze, freeze_hash, verdict, causes, reading, costs, spend):
    m = {}
    m["FrWorkspaces"] = str(a.workspaces)
    m["FrQuestions"] = f"{a.accuracy['rag-wide']['grader']['overall']['n']:,}"
    m["FrPerWorkspace"] = str(a.accuracy["rag-wide"]["grader"]["overall"]["n"] // a.workspaces)
    m["FrPrimary"] = str(a.primary("rag-wide")["n"])
    harm_n = sum(a.kind("rag-wide", k)["n"] for k in ("unchanged", "unanswerable"))
    m["FrHarmN"] = str(harm_n)
    m["FrHistoryN"] = str(a.kind("rag-wide", "history")["n"])
    m["FrAnswers"] = f"{a.data['answers']:,}"
    m["FrFailed"] = str(sum(r["counts"]["failed"] for r in a.data["outcomes"]))
    seeds = freeze["seeds"]["test"]
    m["FrSeedFirst"], m["FrSeedLast"] = str(seeds[0]), str(seeds[-1])
    m["FrFreezeHash"] = freeze_hash[:8]
    m["FrHarnessCommit"] = freeze["code"]["harness"]["commit"][:8]
    m["FrGeneratorCommit"] = freeze["code"]["generator"]["commit"][:8]
    for v in VERSIONS:
        k = camel(name(v))
        p = a.primary(v)
        t = a.time[v]
        m[f"FrAcc{k}"] = pct(p["accuracy"])
        m[f"FrCorrect{k}"] = str(p["correct"])
        m[f"FrLow{k}"] = pct(p["interval"]["low"])
        m[f"FrHigh{k}"] = pct(p["interval"]["high"])
        m[f"FrHarm{k}"] = pct(a.harm_share(v))
        m[f"FrHist{k}"] = pct(a.kind(v, "history")["accuracy"])
        m[f"FrOutdated{k}"] = pct(a.outdated_changed(v))
        m[f"FrMed{k}"] = seconds(t["medianMs"])
        m[f"FrMedMs{k}"] = f"{t['medianMs']:.0f}"
        m[f"FrCost{k}"] = cents(t["meanUsd"])
        m[f"FrTokens{k}"] = f"{t['meanInputTokens']:,.0f}"
        m[f"FrRule{k}"] = pct(a.accuracy[v]["rule"]["primary"]["accuracy"])
        m[f"FrIngest{k}"] = f"{100 * costs[v]:.1f}"
        counts = causes["counts"][v]
        m[f"FrWrong{k}"] = str(counts["wrong"])
        m[f"FrNotShown{k}"] = str(counts["not shown"] + counts["not among the hits"])
        m[f"FrOldValue{k}"] = str(counts["old value"])
        m[f"FrShown{k}"] = pct(counts["newestShown"] / counts["newestKnown"])
        for _, key, values in SLICES:
            for value, _ in values:
                c = primary_slice(a, key, value, v)
                if c:
                    m[f"FrSlice{k}{camel(key)}{camel(value)}"] = pct(c["accuracy"])
        for value, _ in ASKS:
            c = a.slice_accuracy("asks", value, v)
            if c and c["n"]:
                m[f"FrAsks{k}{camel(value)}"] = pct(c["accuracy"])
                m[f"FrAsksCorrect{k}{camel(value)}"] = str(c["correct"])
    m["FrAsksOnDayN"] = str(a.slice_accuracy("asks", "tracker-on-day", "rag-wide")["n"])
    for i, n in enumerate(freeze["deciding"]):
        c, key = a.comparisons[n], f"FrDec{WORDS[i]}"
        m[f"{key}Diff"], m[f"{key}Gap"] = points(c["difference"]), f"{abs(100 * c['difference']):.1f}"
        m[f"{key}Low"], m[f"{key}High"] = points(c["interval"]["low"]), points(c["interval"]["high"])
        m[f"{key}Wins"], m[f"{key}Losses"], m[f"{key}N"] = str(c["firstOnly"]), str(c["secondOnly"]), str(c["n"])
        m[f"{key}Holm"] = p_text(c["holmP"])
        m[f"{key}Held"] = "held" if lead_holds(c) else "did not hold"
    for i, n in enumerate(freeze["noHarm"]):
        c, key = a.comparisons[n], f"FrNoHarm{WORDS[i]}"
        m[f"{key}Diff"], m[f"{key}Low"], m[f"{key}High"] = points(c["difference"]), points(c["interval"]["low"]), points(c["interval"]["high"])
        m[f"{key}First"], m[f"{key}Second"], m[f"{key}N"] = str(c["firstCorrect"]), str(c["secondCorrect"]), str(c["n"])
        m[f"{key}Wins"], m[f"{key}Losses"] = str(c["firstOnly"]), str(c["secondOnly"])
        m[f"{key}Held"] = "held" if harm_holds(c) else "did not hold"
    for key in ("index", "timeline"):
        v = verdict[key]
        m[f"FrVerdict{camel(key)}"] = "held" if v["met"] else "did not hold"
        m[f"FrSlower{camel(key)}"] = f"{v['slowerMs']:+.0f}".replace("-", "$-$")
    comparison_macros(m, "FrCmp", a.comparisons)
    reading_macros(m, "FrRead", reading)
    m["FrPrepEmbed"] = f"{costs['_embed']:.3f}"
    m["FrPrepExtract"] = f"{costs['_extract']:.2f}"
    m["FrPrepNotes"] = f"{costs['_notes']:.2f}"
    m["FrPrepExtractMin"] = f"{costs['_extractSeconds'] / 60:.0f}"
    m["FrPrepNotesSec"] = f"{costs['_notesSeconds']:.0f}"
    for k, v in spend.items():
        m[f"FrSpend{camel(k)}"] = f"{v:.2f}"
    m["FrDisagreements"] = str(a.data["disagreements"])
    lines = ["% Written by fresh.py from the fresh comparison's files. Do not edit by hand."]
    for key in sorted(m):
        if not key.isalpha():
            raise SystemExit(f"macro name {key} is not letters only")
        lines.append(f"\\newcommand{{\\{key}}}{{{m[key]}}}")
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("--result", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    r = args.result
    freeze = load(r, "freeze.json")
    with open(os.path.join(r, "freeze.sha256")) as f:
        freeze_hash = next(line.split()[0] for line in f if line.strip().endswith("freeze.json"))
    a = Analysis(os.path.join(r, "analysis-fresh.json"))
    missing = [v for v in VERSIONS if not a.has(v)]
    if missing:
        raise SystemExit(f"the analysis holds no answers of {', '.join(missing)}")
    verdict = verdicts(a, freeze)
    causes = load(r, "causes-fresh.json")
    reading = load(r, "reading-fresh.json")
    costs = ingest_costs(r, a)
    spend = load(r, "spend.json")
    os.makedirs(args.out, exist_ok=True)
    files = {
        "fresh-main": main_table(a, costs),
        "fresh-deciding": deciding_table(a, freeze, verdict),
        "fresh-slices": slices_table(a),
        "fresh-asks": asks_table(a),
        "fresh-causes": causes_table(causes),
        "fresh-reading": reading_table(reading, costs),
        "fresh-chart": chart(a),
        "fresh-numbers": numbers(a, freeze, freeze_hash, verdict, causes, reading, costs, spend),
    }
    for stem, text in files.items():
        with open(os.path.join(args.out, f"{stem}.tex"), "w") as f:
            f.write(text)
    print(f"wrote {', '.join(sorted(files))} to {args.out}")


if __name__ == "__main__":
    main()

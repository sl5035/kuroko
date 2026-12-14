"""Write the report's tables, chart and numbers from the run's own files, so that no number is typed by hand.

usage: tables.py --freeze <freeze.json> --analysis <analysis.json> --out <dir>
                 [--reading <reading.json>] [--homes <dir>] [--workspaces <dir>]
                 [--labelled-extraction <json>] [--labelled-verdict <json>]
                 [--pilot <analysis.json>] [--pilot-reading-before <json>] [--pilot-reading-after <json>]

Each table is a whole LaTeX float in <out>/<name>.tex, which the report puts in place with \\input. Numbers the prose
quotes are macros in <out>/numbers.tex. Reads only, calls no model.
"""
import argparse
import glob
import json
import math
import os
import statistics

FAST_NAMES = {"rag-new": "rag", "rag-history-new": "rag-history"}
SMALL_OF = {
    "rag-small": "rag-new",
    "rag-history-small": "rag-history-new",
    "rag-lines-small": "rag-lines",
    "rag-wide-small": "rag-wide",
    "same-layout-small": "same-layout",
    "read-all-small": "read-all",
    "timeline-built-small": "timeline-built",
    "timeline-full-small": "timeline-full",
}
EXISTING = ["rag-new", "rag-history-new", "rag-lines", "rag-wide", "same-layout", "read-all", "agent"]
TIMELINE = ["timeline-tracker", "timeline-built", "timeline-full", "wide-full", "product"]
BASELINE = "rag-wide"
SLICE_VERSIONS = ["rag-lines", "same-layout", "timeline-built", "timeline-full", "wide-full"]
SLICE_ROWS = [
    ("Stale container", [("staleContainer=true", "Saved again after the change"), ("staleContainer=false", "Not saved again (control)")]),
    (
        "Look-alike line",
        [
            ("lookAlike=echo", "Echo of the old value"),
            ("lookAlike=proposal", "Proposal nobody takes up"),
            ("lookAlike=narrower", "Narrower case"),
            ("lookAlike=none", "None (control)"),
        ],
    ),
    (
        "Wording of the change",
        [("lastChangeWording=same", "First statement's words"), ("lastChangeWording=other", "Other words"), ("lastChangeWording=reference", "By reference only")],
    ),
    ("Where the change is told", [("lastChangePlace=chat", "Chat thread"), ("lastChangePlace=meeting", "Meeting"), ("lastChangePlace=document", "Document edit")]),
    ("Changes", [("changes=1", "One"), ("changes=2", "Two"), ("changes=4", "Four")]),
    ("Newest statement", [("newestShown=yes", "Among the 8 hits"), ("newestShown=no", "Not among them")]),
]
ABLATIONS = [("full-no-spoken", "No spoken changes"), ("full-no-linking", "No linking"), ("full-no-marks", "No marks on decisions")]
CLAIM_SLICES = [("", "Primary"), ("@staleContainer=true", "Stale"), ("@lookAlike!=none", "Look-alike"), ("@newestShown=no", "Not among hits")]
SCOPE_WORDS = {
    "primary": "Primary",
    "primary staleContainer=true": "Stale container",
    "primary lookAlike!=none": "Look-alike line",
    "primary newestShown=no": "Newest statement not among the 8 hits",
}
WORD_NUMBERS = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"]


def camel(name):
    spelled = "".join(f"-{WORD_NUMBERS[int(ch) - 1] if ch != '0' else 'Zero'}-" if ch.isdigit() else ch for ch in name)
    return "".join(part[:1].upper() + part[1:] for part in spelled.replace(".", "-").split("-") if part)


def sys_name(version):
    return f"\\sys{{{FAST_NAMES.get(version, version)}}}"


def header_name(version):
    name = FAST_NAMES.get(version, version)
    head, _, tail = name.partition("-")
    return f"\\sys{{{head}-}}\\newline\\sys{{{tail}}}" if tail and len(name) > 9 else f"\\sys{{{name}}}"


def pct(x, digits=1):
    return "n/a" if x is None else f"{100 * x:.{digits}f}"


def pct_ci(acc):
    if acc is None or acc["n"] == 0:
        return "n/r"
    return f"{pct(acc['accuracy'])} [{pct(acc['interval']['low'], 0)}, {pct(acc['interval']['high'], 0)}]"


def points(x):
    return "n/a" if x is None else f"{100 * x:+.1f}".replace("-", "$-$")


def p_text(p):
    if p is None:
        return "n/a"
    return "$<$0.001" if p < 0.001 else f"{p:.3f}"


def seconds(ms):
    return "n/a" if ms is None else f"{ms / 1000:.2f}"


def cents(usd):
    return "n/a" if usd is None else f"{100 * usd:.2f}"


class Analysis:
    def __init__(self, path):
        self.path = path
        self.data = json.load(open(path))
        self.accuracy = {row["version"]: row for row in self.data["accuracy"]}
        self.outcomes = {row["version"]: row for row in self.data["outcomes"]}
        self.time = {row["version"]: row for row in self.data["timeAndCost"]}
        self.comparisons = {row["name"]: row for row in self.data["comparisons"]}
        self.slices = {row["key"]: {value["value"]: value for value in row["values"]} for row in self.data["slices"]}
        self.workspaces = len(self.data["workspaces"])
        most = max((row["grader"]["primary"]["n"] for row in self.data["accuracy"]), default=0)
        self.per_workspace = most / self.workspaces if self.workspaces else 0

    def has(self, version):
        return version in self.accuracy

    def primary(self, version):
        return self.accuracy[version]["grader"]["primary"] if self.has(version) else None

    def kind(self, version, kind):
        return self.accuracy[version]["grader"]["kinds"].get(kind) if self.has(version) else None

    def workspaces_of(self, version):
        primary = self.primary(version)
        return round(primary["n"] / self.per_workspace) if primary and self.per_workspace else 0

    def harm_share(self, version):
        kinds = [self.kind(version, kind) for kind in ("unchanged", "unanswerable")]
        n = sum(k["n"] for k in kinds if k)
        return None if n == 0 else sum(k["correct"] for k in kinds if k) / n

    def outdated_changed(self, version):
        row = self.outcomes.get(version)
        return None if row is None else row["outdated"]["changed"]["share"]

    def slice_accuracy(self, key, value, version):
        entry = self.slices.get(key, {}).get(value)
        if entry is None:
            return None
        for row in entry["versions"]:
            if row["version"] == version:
                return row
        return None


def float_table(env, label, caption, colspec, header, rows, note=None, width="\\textwidth", placement="t"):
    lines = [
        f"\\begin{{{env}}}[{placement}]",
        f"\\caption{{{caption}}}",
        f"\\label{{{label}}}",
        "\\small",
        f"\\begin{{tabularx}}{{{width}}}{{{colspec}}}",
        "\\toprule",
        " & ".join(header) + " \\\\",
        "\\midrule",
    ]
    for row in rows:
        lines.append(row if isinstance(row, str) else " & ".join(row) + " \\\\")
    lines += ["\\bottomrule", "\\end{tabularx}"]
    if note:
        lines.append(f"\\par\\smallskip\\footnotesize {note}")
    lines.append(f"\\end{{{env}}}")
    return "\n".join(lines) + "\n"


def rule_of(analysis, first, harm_name, decide_name):
    decide = analysis.comparisons.get(decide_name)
    harm = analysis.comparisons.get(harm_name)
    first_ms = analysis.time.get(first, {}).get("medianMs")
    base_ms = analysis.time.get(BASELINE, {}).get("medianMs")
    slower = None if first_ms is None or base_ms is None else first_ms - base_ms
    gain = decide is not None and decide["difference"] is not None and decide["difference"] >= 0.05
    significant = decide is not None and decide["holmP"] is not None and decide["holmP"] < 0.05
    harmless = harm is not None and harm["difference"] is not None and harm["difference"] >= -0.01
    quick = slower is not None and slower <= 300
    return {
        "decide": decide,
        "harm": harm,
        "slowerMs": slower,
        "gain": gain,
        "significant": significant,
        "harmless": harmless,
        "quick": quick,
        "met": gain and significant and harmless and quick,
    }


def main_table(a):
    rows = []
    notes = []
    for group, versions in (("Existing methods", EXISTING), ("The timeline", TIMELINE)):
        rows.append(f"\\multicolumn{{7}}{{@{{}}l}}{{\\emph{{{group}}}}} \\\\")
        for v in versions:
            if not a.has(v):
                rows.append([sys_name(v)] + ["n/r"] * 6)
                continue
            mark = ""
            covered = a.workspaces_of(v)
            if covered < a.workspaces:
                mark = "$^{\\dagger}$" if v == "agent" else "$^{\\ddagger}$"
                notes.append(f"{sys_name(v)} on {covered} of the {a.workspaces} workspaces.")
            t = a.time[v]
            rows.append(
                [
                    sys_name(v) + mark,
                    pct_ci(a.primary(v)),
                    pct(a.outdated_changed(v)),
                    pct(a.harm_share(v)),
                    seconds(t["medianMs"]),
                    seconds(t["p95Ms"]),
                    cents(t["meanUsd"]),
                ]
            )
    primary_n = a.primary(BASELINE)["n"] if a.has(BASELINE) else 0
    caption = (
        f"Every system on the {a.workspaces} test workspaces, answered by GPT-6.2 Sol at low effort. Correct answers on the "
        f"{primary_n} primary questions in percent, with Wilson 95\\% intervals. Outdated is the share of the "
        "answers to changed facts that gave a replaced value. Time is from the question to the last word of the answer. "
        "\\sys{rag} and \\sys{rag-history} are answered under the same prompt as every other system."
    )
    header = [
        "System",
        "Primary questions, correct",
        "Changed facts, outdated",
        "Unchanged and unanswerable, correct",
        "Median time (s)",
        "95th percentile time (s)",
        "Cost per answer (cents)",
    ]
    return float_table("table*", "tab:main", caption, "@{}lCCCCCC@{}", header, rows, " ".join(notes) or None)


def deciding_table(a, freeze):
    rows = []
    for i, name in enumerate(freeze["deciding"], 1):
        c = a.comparisons[name]
        diff = f"{points(c['difference'])} [{points(c['interval']['low'])}, {points(c['interval']['high'])}]"
        rows.append(
            [
                str(i),
                f"{sys_name(c['first'])} vs {sys_name(c['second'])}",
                SCOPE_WORDS.get(c["scope"].replace(",", ""), c["scope"]),
                str(c["n"]),
                f"{c['firstOnly']} / {c['secondOnly']}",
                diff,
                p_text(c["pValue"]),
                p_text(c["holmP"]),
            ]
        )
    rows.append("\\midrule")
    for reading, first, harm_name, decide_name in readings(freeze):
        r = rule_of(a, first, harm_name, decide_name)
        h = r["harm"]
        harm_text = "n/a" if h is None else f"{points(h['difference'])} [{points(h['interval']['low'])}, {points(h['interval']['high'])}]"
        rows.append(
            f"\\multicolumn{{3}}{{@{{}}l}}{{Reading {reading}, harm check: unchanged and unanswerable}} & {h['n'] if h else ''} & "
            f"{h['firstOnly'] if h else ''} / {h['secondOnly'] if h else ''} & {harm_text} & {p_text(h['pValue']) if h else ''} & \\\\"
        )
        slower = "n/a" if r["slowerMs"] is None else f"{r['slowerMs']:+.0f}\\,ms".replace("-", "$-$")
        rows.append(f"\\multicolumn{{3}}{{@{{}}l}}{{Reading {reading}, median time against \\sys{{{BASELINE}}}}} & & & {slower} & & \\\\")
        verdict = "Yes" if r["met"] else "No"
        why = ", ".join(
            reason
            for reason, ok in (
                ("gain under 5 points", r["gain"]),
                ("Holm $p \\geq 0.05$", r["significant"]),
                ("harm over 1 point", r["harmless"]),
                ("over 300\\,ms slower", r["quick"]),
            )
            if not ok
        )
        rows.append(
            f"\\multicolumn{{3}}{{@{{}}l}}{{\\textbf{{Reading {reading}: rule met}}}} & \\multicolumn{{5}}{{l}}{{\\textbf{{{verdict}}}{(': ' + why) if why else ''}}} \\\\"
        )
    caption = (
        "The seven deciding comparisons, fixed in the freeze, and the rule's other conditions for its two readings. "
        "Differences in points on the same questions, positive when the first system is ahead, with 95\\% bootstrap intervals over "
        "workspaces. Wins / losses count the questions only the first, or only the second, answered correctly."
    )
    header = ["\\#", "Compared", "Questions", "$n$", "Wins / losses", "Difference (95\\% interval)", "Exact McNemar $p$", "Holm $p$"]
    return float_table("table*", "tab:deciding", caption, "@{}lp{0.21\\textwidth}p{0.17\\textwidth}ccp{0.16\\textwidth}CC@{}", header, rows)


def readings(freeze):
    harm_a, harm_b = freeze["harm"]
    return [("A", "timeline-full", harm_a, freeze["deciding"][0]), ("B", "wide-full", harm_b, freeze["deciding"][5])]


SLICE_MACROS = {}


def slices_table(a):
    versions = [v for v in SLICE_VERSIONS if a.has(v)]
    rows = []
    for label, values in SLICE_ROWS:
        for j, (cond, words) in enumerate(values):
            cells = [label if j == 0 else "", words]
            base = None
            n = ""
            per = []
            for v in versions:
                c = a.comparisons.get(f"{v},{BASELINE}@primary@{cond}")
                if c is None or c["n"] == 0:
                    per.append("n/a")
                    continue
                n = str(c["n"])
                base = pct(c["secondCorrect"] / c["n"], 0)
                per.append(pct(c["firstCorrect"] / c["n"], 0))
                SLICE_MACROS[f"Slice{camel(v)}{camel(cond.replace('=', '-'))}"] = per[-1]
                SLICE_MACROS[f"Slice{camel(BASELINE)}{camel(cond.replace('=', '-'))}"] = base
                SLICE_MACROS[f"SliceN{camel(cond.replace('=', '-'))}"] = n
            rows.append(cells + [n, base or "n/a"] + per)
    # Plain dated chunks on the stale container, for the text only: the wrong clock with nothing to correct it.
    for v in ("rag-new", "rag-history-new"):
        for cond in ("staleContainer=true", "staleContainer=false"):
            c = a.comparisons.get(f"{v},{BASELINE}@primary@{cond}")
            if c and c["n"]:
                SLICE_MACROS[f"Slice{camel(FAST_NAMES.get(v, v))}{camel(cond.replace('=', '-'))}"] = pct(c["firstCorrect"] / c["n"], 0)
    header = ["Label", "Value", "$n$", header_name(BASELINE)] + [header_name(v) for v in versions]
    caption = (
        "The primary questions by label, percent correct on GPT-6.2 Sol. The rows where the timeline should not help are reported "
        "with the same weight as those where it should. ``Among the 8 hits'' means that the newest statement of the gold answer was "
        "among the 8 hits of the search every system shares."
    )
    colspec = "@{}ll" + "C" * (2 + len(versions)) + "@{}"
    return float_table("table*", "tab:slices", caption, colspec, header, rows, placement="!h")


def kinds_table(a):
    versions = [v for v in ["rag-history-new", "rag-wide", "same-layout", "timeline-built", "timeline-full", "wide-full", "read-all"] if a.has(v)]
    asks = [("value-before", "Decision before"), ("changed-when", "When it changed"), ("tracker-now", "Tracker now"), ("tracker-before", "Tracker before"), ("tracker-on-day", "Tracker on a day")]
    rows = []
    for v in versions:
        cells = [sys_name(v), pct(a.primary(v)["accuracy"], 0)]
        for value, _ in asks:
            s = a.slice_accuracy("asks", value, v)
            cells.append("n/a" if s is None else pct(s["accuracy"], 0))
        for kind in ("unchanged", "unanswerable"):
            k = a.kind(v, kind)
            cells.append("n/a" if k is None else pct(k["accuracy"], 0))
        rows.append(cells)
    n_of = lambda value: a.slices.get("asks", {}).get(value, {}).get("questions", "")
    header = (
        ["System", f"Decision now, changed (primary, {a.primary(BASELINE)['n']})"]
        + [f"{words} ({n_of(value)})" for value, words in asks]
        + [f"Unchanged ({a.kind(BASELINE, 'unchanged')['n']})", f"Unanswerable ({a.kind(BASELINE, 'unanswerable')['n']})"]
    )
    caption = "Every kind of question on the test workspaces, percent correct on GPT-6.2 Sol, with the number of questions of each kind."
    return float_table("table*", "tab:kinds", caption, "@{}l" + "C" * 8 + "@{}", header, rows, placement="!h")


def ablation_table(a):
    rows = []
    whole = []
    for cond, _ in CLAIM_SLICES:
        c = a.comparisons.get(f"{ABLATIONS[0][0]},timeline-full@primary{cond}")
        whole.append("n/a" if c is None or not c["n"] else f"{pct(c['secondCorrect'] / c['n'], 1)} ({c['n']})")
    rows.append(["\\sys{timeline-full}"] + whole)
    for v, words in ABLATIONS:
        cells = [words]
        for cond, _ in CLAIM_SLICES:
            c = a.comparisons.get(f"{v},timeline-full@primary{cond}")
            if c is None or not c["n"]:
                cells.append("n/a")
                continue
            cells.append(f"{pct(c['firstCorrect'] / c['n'], 1)} ({points(c['difference'])}, $p$ {p_text(c['pValue'])})")
        rows.append(cells)
    caption = (
        "\\sys{timeline-full} with one part switched off, percent correct on the primary questions and the slices of three deciding comparisons, "
        "with the number of questions in the first row. In brackets: the difference in points from \\sys{timeline-full}, and the "
        "exact McNemar $p$. The version with the days left out of the records was not run."
    )
    header = ["Version"] + [words for _, words in CLAIM_SLICES]
    return float_table("table*", "tab:ablation", caption, "@{}lCCCC@{}", header, rows, placement="!h")


def small_table(a):
    rows = []
    for small, fast in SMALL_OF.items():
        if not a.has(small):
            continue
        t = a.time[small]
        fast_acc = a.primary(fast)
        mark = "$^{\\ddagger}$" if a.has(fast) and a.workspaces_of(fast) < a.workspaces else ""
        rows.append(
            [
                sys_name(fast),
                pct_ci(a.primary(small)),
                pct(a.outdated_changed(small)),
                seconds(t["medianMs"]),
                cents(t["meanUsd"]),
                (pct(fast_acc["accuracy"]) + mark) if fast_acc else "n/r",
            ]
        )
    caption = (
        "The one-call systems on the small answer model, GPT-6 Luna, on every test workspace: percent correct on the primary "
        "questions with 95\\% intervals, the outdated share of answers to changed facts, the median time, the cost per answer, and "
        "the same system's primary accuracy on GPT-6.2 Sol."
    )
    header = ["System", "Primary, correct", "Changed, outdated", "Median time (s)", "Cost (cents)", "On GPT-6.2 Sol"]
    note = "$^{\\ddagger}$ On GPT-6.2 Sol, \\sys{read-all} answered only the first half of the test workspaces." if any("ddagger" in r[-1] for r in rows) else None
    return float_table("table*", "tab:small", caption, "@{}lCCCCC@{}", header, rows, note, placement="!h")


def agreement_table(a):
    ag = a.data["agreement"]
    raw, weighted = ag["overall"]["raw"], ag["overall"]["weighted"]
    if ag["handGrades"] == 0:
        rows = [["Correct", "\\TBD", "\\TBD"], ["Incorrect", "\\TBD", "\\TBD"]]
        tail = "Answers graded by hand: \\TBD. Cohen's kappa: \\TBD."
    else:
        cell = lambda key: f"{raw['cells'][key]} ({weighted['cells'][key]:.1f})"
        rows = [["Correct", cell("bothCorrect"), cell("firstOnly")], ["Incorrect", cell("secondOnly"), cell("bothIncorrect")]]
        tail = (
            f"Answers graded by hand: {ag['handGrades']}, matched to a judge's grade: {ag['matched']}. Agreement {pct(raw['agree'])}\\% "
            f"counted and {pct(weighted['agree'])}\\% weighted. Cohen's kappa {raw['kappa']:.2f} counted and {weighted['kappa']:.2f} weighted."
        )
    rows.append(f"\\midrule\n\\multicolumn{{3}}{{@{{}}p{{0.95\\columnwidth}}}}{{{tail}}} \\\\")
    caption = (
        "The LLM judge against the author's blind grades by hand. Rows are the judge's verdict, columns the hand grade. Each "
        "cell counts the grades as drawn, and in brackets weights each drawn answer by its stratum's size, which estimates the "
        "table over every answer of the run."
    )
    return float_table("table", "tab:agreement", caption, "@{}lCC@{}", ["LLM judge", "Hand: correct", "Hand: incorrect"], rows, width="\\columnwidth")


def reading_rows(pooled_home):
    s = pooled_home["statements"]
    rows = [("Statements of a decision's value read, all", s["all"])]
    for key, words in (("chat", "in chat"), ("meeting", "in a meeting"), ("document", "in a document")):
        rows.append((f"\\quad {words}", s["byPlace"][key]))
    for key, words in (("first", "the first statement"), ("same", "a change in the same words"), ("other", "a change in other words"), ("reference", "a change by reference only")):
        rows.append((f"\\quad {words}", s["byWording"][key]))
    return rows


def ratio(entry):
    if entry is None or not entry.get("n"):
        return "n/a"
    share = entry["hits"] / entry["n"]
    interval = entry.get("interval")
    ci = f" [{interval['low']:.2f}, {interval['high']:.2f}]" if interval else ""
    return f"{share:.2f}{ci} ({entry['hits']} of {entry['n']})"


def ingest(homes, workspaces_dir):
    out = {}
    for linking in ("on", "off"):
        files = sorted(glob.glob(os.path.join(homes, "*", f"{linking}.prepared.json")))
        if not files:
            continue
        rows = [json.load(open(f)) for f in files]
        events = 0
        for row in rows:
            ws = os.path.join(workspaces_dir, row["workspace"]) if workspaces_dir else None
            if ws and os.path.isdir(ws):
                for stream in ("slack", "meetings", "docs", "linear", "github"):
                    path = os.path.join(ws, f"{stream}.jsonl")
                    if os.path.exists(path):
                        events += sum(1 for _ in open(path))
        out[linking] = {
            "homes": len(rows),
            "usd": sum(r["costUsd"] for r in rows),
            "seconds": sum(r["seconds"] for r in rows),
            "units": sum(r["read"] for r in rows),
            "events": events,
            "unanswered": sum(r["unanswered"] for r in rows),
            "statements": statistics.median(r["statements"] for r in rows),
        }
    return out


def reading_table(reading, labelled_extraction, labelled_verdict, ingested, a, set_name):
    on = reading["pooled"]["on"] if reading else None
    off = reading["pooled"]["off"] if reading else None
    rows = []
    if labelled_extraction:
        sc = labelled_extraction["score"]
        rows.append(["Extraction precision", f"{sc['units']} labelled units", f"{sc['precision']:.2f} ({sc['correct']} of {sc['passed']})"])
        rows.append(["Extraction recall", f"{sc['units']} labelled units", f"{sc['recall']:.2f} ({sc['found']} of {sc['gold']})"])
    if labelled_verdict:
        sc = labelled_verdict["score"]
        right = sum(row[k] for k, row in sc["confusion"].items() if k in row)
        rows.append(["Verdict accuracy", f"{sc['pairs']} labelled pairs", f"{right / sc['pairs']:.2f} ({right} of {sc['pairs']})"])
    if on:
        for words, entry in reading_rows(on):
            rows.append([words, f"{set_name}, linking on", ratio(entry)])
        rows.append(["Look-alike lines read as a decision", f"{set_name}, linking on", ratio(on["lookAlikes"]["all"]["lines"])])
        for kind in ("echo", "proposal", "narrower"):
            rows.append([f"\\quad {kind}", f"{set_name}, linking on", ratio(on["lookAlikes"]["byKind"][kind]["lines"])])
        rows.append(["Linking precision", f"{set_name}, linking on", ratio(on["linking"]["precision"])])
        rows.append(["Linking recall", f"{set_name}, linking on", ratio(on["linking"]["recall"])])
        rows.append(["Statements read, all", f"{set_name}, linking off", ratio(off["statements"]["all"])])
        rows.append(["Linking recall", f"{set_name}, linking off", ratio(off["linking"]["recall"])])
    break_even = {}
    if ingested.get("on"):
        g = ingested["on"]
        per_ws = g["usd"] / g["homes"]
        rows.append(["Ingest cost, linking on", "Dollars per 1,000 events", f"{1000 * g['usd'] / g['events']:.3f}" if g["events"] else "n/a"])
        rows.append(["Ingest cost, linking on", "Dollars per workspace", f"{per_ws:.2f}"])
        rows.append(["Ingest time, linking on", "Seconds per 1,000 events, one at a time", f"{1000 * g['seconds'] / g['events']:.0f}" if g["events"] else "n/a"])
        for other in ("rag-wide", "read-all"):
            if a.has(other) and a.has("timeline-full"):
                saving = a.time[other]["meanUsd"] - a.time["timeline-full"]["meanUsd"]
                value = "never" if saving <= 0 else f"{math.ceil(per_ws / saving)}"
                break_even[other] = value
                rows.append(["Break-even", f"Questions a workspace, against \\sys{{{other}}}", value])
    caption = (
        "How well extraction at ingest works. The labelled sets were extracted before the study's changes to the extractor. On the test "
        "workspaces extraction is measured against the generator's truth, with 95\\% intervals. Break-even is the number of "
        "questions to one workspace after which extraction at ingest and answering with \\sys{timeline-full} costs less than answering "
        "with the other system, counting all of the ingest's cost."
    )
    return float_table("table*", "tab:reading", caption, "@{}LLl@{}", ["Measure", "Set", "Value"], rows, placement="!h"), break_even


def pilot_tables(pilot, before, after):
    out = []
    if before and after:
        b, f = before["pooled"]["on"], after["pooled"]["on"]
        rows = []
        for (words, eb), (_, ef) in zip(reading_rows(b), reading_rows(f)):
            rows.append([words, ratio(eb), ratio(ef)])
        rows.append(["Linking precision", ratio(b["linking"]["precision"]), ratio(f["linking"]["precision"])])
        rows.append(["Linking recall", ratio(b["linking"]["recall"]), ratio(f["linking"]["recall"])])
        rows.append(["Narrower look-alikes read as a decision", ratio(b["lookAlikes"]["byKind"]["narrower"]["lines"]), ratio(f["lookAlikes"]["byKind"]["narrower"]["lines"])])
        rows.append(["Echoes and proposals read as a decision", ratio(merge(b, ["echo", "proposal"])), ratio(merge(f, ["echo", "proposal"]))])
        caption = (
            "Extraction on the 8 practice workspaces against the generator's truth, linking on, before and after the decisions on "
            "record were shown to the extractor and its output limit was raised."
        )
        out.append(float_table("table*", "tab:pilot-reading", caption, "@{}Lll@{}", ["Measure", "Before", "After"], rows, placement="!h"))
    if pilot:
        order = sorted(pilot.accuracy, key=lambda v: -pilot.primary(v)["accuracy"])
        rows = []
        for v in order:
            label = "\\sys{timeline-full}, before the fix" if v == "timeline-nocheck" else sys_name(v)
            depends = v in ("timeline-built", "full-no-spoken", "full-no-marks", "full-no-linking")
            rows.append([label + ("$^{*}$" if depends else ""), pct_ci(pilot.primary(v)), seconds(pilot.time[v]["medianMs"]), cents(pilot.time[v]["meanUsd"])])
        caption = (
            f"The practice pilot: every system on the {pilot.workspaces} practice workspaces, percent correct on the "
            f"{pilot.primary('rag-wide')['n']} primary questions, GPT-6.2 Sol. These are the numbers the freeze rests on."
        )
        note = "$^{*}$ Answered on the data folders prepared before the fix."
        out.append(float_table("table*", "tab:pilot", caption, "@{}lCCC@{}", ["System", "Primary, correct", "Median time (s)", "Cost (cents)"], rows, note, placement="!h"))
    return "\n".join(out)


def merge(home, kinds):
    hits = sum(home["lookAlikes"]["byKind"][k]["lines"]["hits"] for k in kinds)
    n = sum(home["lookAlikes"]["byKind"][k]["lines"]["n"] for k in kinds)
    return {"hits": hits, "n": n}


# Labels only where they do not sit on each other: plain rag and rag-history lie under timeline-full's label.
CHART_LABELLED = {"rag-lines", "rag-wide", "same-layout", "read-all", "agent", "timeline-full", "wide-full", "product"}
CHART_LABELLED_SMALL = {"rag-wide", "read-all"}
# Labels that would run into a neighbouring point if they sat to the right of their own.
CHART_LABEL_LEFT = {"rag-wide"}
CHART_TICKS = [500, 700, 1000, 1500, 2000, 3000, 5000, 7000, 10000, 15000, 20000, 30000, 50000]


def chart(a):
    fast, small = [], []
    for p in a.data["chart"]["points"]:
        if p["medianMs"] is None or p["accuracy"] is None:
            continue
        version = SMALL_OF.get(p["version"], p["version"])
        labelled = CHART_LABELLED_SMALL if p["version"] in SMALL_OF else CHART_LABELLED
        label = FAST_NAMES.get(version, version) if version in labelled else ""
        (small if p["version"] in SMALL_OF else fast).append((p, label))

    def coords(series):
        return "\n".join(
            f"      ({p['medianMs']:.0f}, {100 * p['accuracy']:.1f}) +- (0, {100 * (p['high'] - p['low']) / 2:.1f})" for p, _ in series
        )

    # Each label is its own node, so that one that would run into a neighbour's point can sit to the left of its own.
    def labels(series, colour):
        return "".join(
            f"    \\node[font=\\tiny, text={colour}, inner sep=3pt, anchor={'east' if label in CHART_LABEL_LEFT else 'west'}] "
            f"at (axis cs:{p['medianMs']:.0f},{100 * p['accuracy']:.1f}) {{{label}}};\n"
            for p, label in series
            if label
        )

    times = [p["medianMs"] for p, _ in fast + small]
    ticks = ",".join(str(t) for t in CHART_TICKS if min(times) / 1.3 <= t <= max(times) * 1.3)
    small_plot = (
        f"""    \\addplot+[only marks, mark=triangle*, error bars/.cd, y dir=both, y explicit] coordinates {{
{coords(small)}
    }};
    \\addlegendentry{{GPT-6 Luna}}
"""
        if small
        else ""
    )
    return f"""\\begin{{tikzpicture}}
  \\begin{{axis}}[
    width=\\columnwidth, height=7cm, xmode=log, log ticks with fixed point, xtick={{{ticks}}},
    xlabel={{Median time to answer (ms, log scale)}}, ylabel={{Primary questions correct (\\%)}},
    legend pos=south east, legend style={{font=\\scriptsize}}, tick label style={{font=\\scriptsize}},
    enlarge x limits=0.15, clip=false]
    \\addplot+[only marks, mark=*, error bars/.cd, y dir=both, y explicit] coordinates {{
{coords(fast)}
    }};
    \\addlegendentry{{GPT-6.2 Sol}}
{small_plot}{labels(fast, "blue")}{labels(small, "red")}  \\end{{axis}}
\\end{{tikzpicture}}
"""


def comparison_macros(macros, prefix, comparisons, skip=()):
    for name, c in comparisons.items():
        # A slice no question falls in has no difference and no interval to write.
        if name in skip or c["n"] == 0:
            continue
        key = prefix + camel(name.replace(",", "-vs-").replace("@", "-at-").replace("!=", "-not-").replace("=", "-is-"))
        macros[f"{key}Diff"] = points(c["difference"])
        macros[f"{key}Gap"] = "n/a" if c["difference"] is None else f"{abs(100 * c['difference']):.1f}"
        macros[f"{key}Low"] = points(c["interval"]["low"])
        macros[f"{key}High"] = points(c["interval"]["high"])
        macros[f"{key}P"] = p_text(c["pValue"])
        macros[f"{key}Wins"] = str(c["firstOnly"])
        macros[f"{key}Losses"] = str(c["secondOnly"])
        macros[f"{key}N"] = str(c["n"])


def reading_macros(macros, prefix, reading):
    on = reading["pooled"]["on"]
    share = lambda e: f"{e['hits'] / e['n']:.2f}" if e["n"] else "n/a"
    macros[f"{prefix}Recall"] = share(on["statements"]["all"])
    for place in ("chat", "meeting", "document"):
        macros[f"{prefix}Recall{camel(place)}"] = share(on["statements"]["byPlace"][place])
    for wording in ("first", "same", "other", "reference"):
        macros[f"{prefix}Recall{camel(wording)}"] = share(on["statements"]["byWording"][wording])
    macros[f"{prefix}LinkPrecision"] = share(on["linking"]["precision"])
    precision = on["linking"]["precision"].get("interval")
    if precision:
        macros[f"{prefix}LinkPrecisionLow"] = f"{precision['low']:.2f}"
        macros[f"{prefix}LinkPrecisionHigh"] = f"{precision['high']:.2f}"
    macros[f"{prefix}LinkRecall"] = share(on["linking"]["recall"])
    narrower = on["lookAlikes"]["byKind"]["narrower"]["lines"]
    macros[f"{prefix}Narrower"] = f"{narrower['hits']} of {narrower['n']}"
    macros[f"{prefix}NarrowerShare"] = share(narrower)
    macros[f"{prefix}EchoProposal"] = str(sum(on["lookAlikes"]["byKind"][k]["lines"]["hits"] for k in ("echo", "proposal")))
    off = reading["pooled"]["off"]
    macros[f"{prefix}OffRecall"] = share(off["statements"]["all"])
    macros[f"{prefix}OffLinkRecall"] = share(off["linking"]["recall"])
    off_narrower = off["lookAlikes"]["byKind"]["narrower"]["lines"]
    macros[f"{prefix}OffNarrower"] = f"{off_narrower['hits']} of {off_narrower['n']}"
    macros[f"{prefix}OffLinkPrecision"] = share(off["linking"]["precision"])
    macros[f"{prefix}LinkPrecisionN"] = f"{on['linking']['precision']['hits']} of {on['linking']['precision']['n']}"
    macros[f"{prefix}LinkRecallN"] = f"{on['linking']['recall']['hits']} of {on['linking']['recall']['n']}"


def numbers(a, freeze, reading, ingested, break_even, pilot=None, pilot_before=None, pilot_after=None):
    macros = {}
    if pilot:
        macros["PilotWorkspaces"] = str(pilot.workspaces)
        macros["PilotPrimaryQuestions"] = str(pilot.primary(BASELINE)["n"])
        for v in pilot.accuracy:
            macros[f"PilotAcc{camel(v)}"] = pct(pilot.primary(v)["accuracy"])
            macros[f"PilotMed{camel(v)}"] = seconds(pilot.time[v]["medianMs"])
            macros[f"PilotCost{camel(v)}"] = cents(pilot.time[v]["meanUsd"])
        comparison_macros(macros, "PilotCmp", pilot.comparisons)
    if pilot_before:
        reading_macros(macros, "PilotBefore", pilot_before)
    if pilot_after:
        reading_macros(macros, "PilotAfter", pilot_after)
    if reading:
        reading_macros(macros, "Test", reading)
    macros["TestWorkspaces"] = str(a.workspaces)
    macros["PrimaryQuestions"] = str(a.primary(BASELINE)["n"]) if a.has(BASELINE) else "n/a"
    macros["AllQuestions"] = f"{a.data['questions']['all']:,}"
    macros["AllAnswers"] = f"{a.data['answers']:,}"
    macros["Disagreements"] = f"{a.data['disagreements']:,}"
    listed = a.path.removesuffix(".json") + ".disagreements.jsonl"
    if os.path.exists(listed):
        rows = [json.loads(line) for line in open(listed)]
        macros["DisagreementsProduct"] = str(sum(1 for r in rows if r["version"] == "product"))
        macros["DisagreementsGraderStricter"] = str(sum(1 for r in rows if r["grader"] == "incorrect" and r["rule"] == "correct"))
    ag = a.data["agreement"]
    if ag["handGrades"] == 0:
        for name in ("HandGrades", "HandAgree", "HandKappa", "HandWeightedAgree", "HandWeightedKappa", "HandGraderOnly", "HandHandOnly"):
            macros[name] = "\\TBD"
    else:
        raw, weighted = ag["overall"]["raw"], ag["overall"]["weighted"]
        macros["HandGrades"] = str(ag["handGrades"])
        macros["HandAgree"] = pct(raw["agree"])
        macros["HandKappa"] = f"{raw['kappa']:.2f}"
        macros["HandWeightedAgree"] = pct(weighted["agree"])
        macros["HandWeightedKappa"] = f"{weighted['kappa']:.2f}"
        macros["HandGraderOnly"] = str(raw["cells"]["firstOnly"])
        macros["HandHandOnly"] = str(raw["cells"]["secondOnly"])
    for v in a.accuracy:
        key = camel(v)
        acc = a.primary(v)
        macros[f"Acc{key}"] = pct(acc["accuracy"])
        macros[f"RuleAcc{key}"] = pct(a.accuracy[v]["rule"]["primary"]["accuracy"])
        macros[f"Low{key}"] = pct(acc["interval"]["low"])
        macros[f"High{key}"] = pct(acc["interval"]["high"])
        macros[f"Med{key}"] = seconds(a.time[v]["medianMs"])
        macros[f"Cost{key}"] = cents(a.time[v]["meanUsd"])
        macros[f"Outdated{key}"] = pct(a.outdated_changed(v))
        macros[f"Harm{key}"] = pct(a.harm_share(v))
        macros[f"Spaces{key}"] = str(a.workspaces_of(v))
    for i, name in enumerate(freeze["deciding"]):
        c = a.comparisons[name]
        key = f"Dec{WORD_NUMBERS[i]}"
        macros[f"{key}Diff"] = points(c["difference"])
        macros[f"{key}Gap"] = "n/a" if c["difference"] is None else f"{abs(100 * c['difference']):.1f}"
        macros[f"{key}Low"] = points(c["interval"]["low"])
        macros[f"{key}High"] = points(c["interval"]["high"])
        macros[f"{key}P"] = p_text(c["pValue"])
        macros[f"{key}Holm"] = p_text(c["holmP"])
        macros[f"{key}N"] = str(c["n"])
        macros[f"{key}Wins"] = str(c["firstOnly"])
        macros[f"{key}Losses"] = str(c["secondOnly"])
        # How many answers would have to be misgraded, all one way, for the two systems to tie.
        macros[f"{key}NetLosses"] = str(abs(c["secondOnly"] - c["firstOnly"]))
    for reading_name, first, harm_name, decide_name in readings(freeze):
        r = rule_of(a, first, harm_name, decide_name)
        key = f"Rule{reading_name}"
        macros[f"{key}Met"] = "met" if r["met"] else "not met"
        macros[f"{key}Harm"] = points(r["harm"]["difference"]) if r["harm"] else "n/a"
        macros[f"{key}Slower"] = "n/a" if r["slowerMs"] is None else f"{r['slowerMs']:+.0f}"
    comparison_macros(macros, "Cmp", a.comparisons, skip=set(freeze["deciding"]))
    if ingested.get("on"):
        g = ingested["on"]
        macros["IngestPerWorkspace"] = f"{g['usd'] / g['homes']:.2f}"
        macros["IngestAllHomes"] = f"{sum(v['usd'] for v in ingested.values()):.2f}"
    for other, value in break_even.items():
        macros[f"BreakEven{camel(other)}"] = value
    lines = ["% Written by tables.py from the run's files. Do not edit by hand."]
    for key in sorted(macros):
        if not key.isalpha():
            raise SystemExit(f"macro name {key} is not letters only")
        lines.append(f"\\newcommand{{\\{key}}}{{{macros[key]}}}")
    return "\n".join(lines) + "\n"


def spend(root):
    """The dollars the run's own files record: answers (combined copies left out), prepared homes and grading logs."""
    answers = prepared = graded = 0.0
    for path in glob.glob(os.path.join(root, "**", "*.jsonl"), recursive=True):
        parts = path.split(os.sep)
        # The follow-up's folder holds a joined copy of these answers, and followup.py sums what the follow-up itself cost.
        if "reach" in parts:
            continue
        if "all" in parts or "combined" in parts or path.endswith((".grades.jsonl", ".evidence.jsonl", ".cassette.jsonl", ".hand.jsonl", "draw.jsonl", "disagreements.jsonl")):
            continue
        with open(path) as f:
            for line in f:
                try:
                    answers += json.loads(line).get("costUsd") or 0
                except (json.JSONDecodeError, AttributeError):
                    break
    for path in glob.glob(os.path.join(root, "homes", "**", "*.prepared.json"), recursive=True):
        prepared += json.load(open(path)).get("costUsd") or 0
    for path in glob.glob(os.path.join(root, "**", "grade*.log"), recursive=True):
        if "reach" in path.split(os.sep):
            continue
        for line in open(path):
            if line.startswith("the calls cost "):
                graded += float(line.split()[3])
    return {"answers": answers, "prepared": prepared, "graded": graded, "total": answers + prepared + graded}


def record_route(answers_path, workspaces_dir):
    """Claim E: the product's answers composed from a tracker's record with no model, graded by the AI grader."""
    grades = {}
    for line in open(answers_path + ".grades.jsonl"):
        g = json.loads(line)
        grades[(g["workspace"], g["questionId"], g["version"])] = g["verdict"] == "correct"
    asks = {}
    for path in glob.glob(os.path.join(workspaces_dir, "*", "questions.json")):
        workspace = os.path.basename(os.path.dirname(path))
        for q in json.load(open(path)):
            asks[(workspace, q["id"])] = q.get("labels", {}).get("asks")
    product = [row for row in map(json.loads, open(answers_path)) if row["version"] == "product"]
    plain = {"tracker-now", "tracker-unchanged"}
    routed = [r for r in product if r.get("fromRecord")]
    eligible = [r for r in product if asks.get((r["workspace"], r["questionId"])) in plain]
    correct = sum(grades.get((r["workspace"], r["questionId"], "product"), False) for r in routed)
    # The Wilson score interval at 95%, which stays inside 0 to 1 when every answer is right.
    n, z = len(routed), 1.96
    centre = (correct + z * z / 2) / (n + z * z) if n else 0
    half = z * math.sqrt(correct * (n - correct) / n + z * z / 4) / (n + z * z) if n else 0
    return {
        "RecordCorrectLow": pct(centre - half) if n else "n/a",
        "RecordCorrectHigh": pct(centre + half) if n else "n/a",
        "RecordAnswers": str(len(routed)),
        "RecordCorrect": str(correct),
        "RecordWrong": str(len(routed) - correct),
        "RecordMedianMs": f"{statistics.median(r['ms'] for r in routed):.0f}" if routed else "n/a",
        "RecordCost": f"{sum(r.get('costUsd') or 0 for r in routed):.2f}",
        "RecordPlainQuestions": str(len(eligible)),
        "RecordPlainRouted": str(sum(1 for r in eligible if r.get("fromRecord"))),
        "RecordOtherKinds": str(sum(1 for r in routed if asks.get((r["workspace"], r["questionId"])) not in plain)),
    }


def load(path):
    return json.load(open(path)) if path else None


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("--freeze", required=True)
    parser.add_argument("--analysis", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--reading")
    parser.add_argument("--homes")
    parser.add_argument("--workspaces")
    parser.add_argument("--labelled-extraction")
    parser.add_argument("--labelled-verdict")
    parser.add_argument("--set-name", default="Test")
    parser.add_argument("--spend-root")
    parser.add_argument("--answers")
    parser.add_argument("--causes")
    parser.add_argument("--pilot")
    parser.add_argument("--pilot-reading-before")
    parser.add_argument("--pilot-reading-after")
    args = parser.parse_args()
    freeze = load(args.freeze)
    a = Analysis(args.analysis)
    reading = load(args.reading)
    ingested = ingest(args.homes, args.workspaces) if args.homes else {}
    os.makedirs(args.out, exist_ok=True)
    reading_tex, break_even = reading_table(reading, load(args.labelled_extraction), load(args.labelled_verdict), ingested, a, args.set_name)
    files = {
        "main": main_table(a),
        "deciding": deciding_table(a, freeze),
        "slices": slices_table(a),
        "kinds": kinds_table(a),
        "ablation": ablation_table(a),
        "small": small_table(a),
        "agreement": agreement_table(a),
        "reading": reading_tex,
        "chart": chart(a),
    }
    pilot = Analysis(args.pilot) if args.pilot else None
    pilot_before, pilot_after = load(args.pilot_reading_before), load(args.pilot_reading_after)
    files["numbers"] = numbers(a, freeze, reading, ingested, break_even, pilot, pilot_before, pilot_after)
    if args.answers and args.workspaces:
        files["numbers"] += "".join(f"\\newcommand{{\\{k}}}{{{v}}}\n" for k, v in record_route(args.answers, args.workspaces).items())
    if args.spend_root:
        spent = spend(args.spend_root)
        files["numbers"] += "".join(f"\\newcommand{{\\Spend{camel(k)}}}{{{v:.0f}}}\n" for k, v in spent.items())
        files["numbers"] += f"\\newcommand{{\\TotalSpend}}{{{spent['total']:.0f}}}\n"
    files["numbers"] += "".join(f"\\newcommand{{\\{k}}}{{{v}}}\n" for k, v in sorted(SLICE_MACROS.items()))
    if args.causes:
        for version, counts in load(args.causes)["counts"].items():
            for cause in ("wrong", "not shown", "not among the hits", "old value", "other"):
                files["numbers"] += f"\\newcommand{{\\Causes{camel(version)}{camel(cause.replace(' ', '-'))}}}{{{counts[cause]}}}\n"
    if pilot or args.pilot_reading_before:
        files["pilot"] = pilot_tables(pilot, pilot_before, pilot_after)
    for name, text in files.items():
        with open(os.path.join(args.out, f"{name}.tex"), "w") as f:
            f.write(text)
    print(f"wrote {', '.join(sorted(files))} to {args.out}")


if __name__ == "__main__":
    main()

"""Write the first test's numbers and the table of the grader's agreement from the run's own files, so that no number is typed by hand.

usage: tables.py --freeze <freeze.json> --analysis <analysis.json> --out <dir>
                 [--reading <reading.json>] [--homes <dir>] [--workspaces <dir>] [--spend-root <dir>]
                 [--answers <answers file>] [--causes <causes.json>]
                 [--pilot <analysis.json>] [--pilot-reading-before <json>] [--pilot-reading-after <json>]

The table is a whole LaTeX float in <out>/agreement.tex, which the report puts in place with \\input. Numbers the prose
quotes are macros in <out>/numbers.tex. Reads only, calls no model. fresh.py, followup.py and final.py import the helpers here.
"""
import argparse
import glob
import json
import math
import os
import statistics

FAST_NAMES = {"rag-new": "rag", "rag-history-new": "rag-history"}
BASELINE = "rag-wide"
SLICE_VERSIONS = ["rag-lines", "same-layout", "timeline-built", "timeline-full", "wide-full"]
SLICE_CONDITIONS = [
    "staleContainer=true",
    "staleContainer=false",
    "lookAlike=echo",
    "lookAlike=proposal",
    "lookAlike=narrower",
    "lookAlike=none",
    "lastChangeWording=same",
    "lastChangeWording=other",
    "lastChangeWording=reference",
    "lastChangePlace=chat",
    "lastChangePlace=meeting",
    "lastChangePlace=document",
    "changes=1",
    "changes=2",
    "changes=4",
    "newestShown=yes",
    "newestShown=no",
]
WORD_NUMBERS = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"]


def camel(name):
    spelled = "".join(f"-{WORD_NUMBERS[int(ch) - 1] if ch != '0' else 'Zero'}-" if ch.isdigit() else ch for ch in name)
    return "".join(part[:1].upper() + part[1:] for part in spelled.replace(".", "-").split("-") if part)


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


def float_table(env, label, caption, colspec, header, rows, width="\\textwidth", placement="t"):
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
    lines += ["\\bottomrule", "\\end{tabularx}", f"\\end{{{env}}}"]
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


def readings(freeze):
    harm_a, harm_b = freeze["harm"]
    return [("A", "timeline-full", harm_a, freeze["deciding"][0]), ("B", "wide-full", harm_b, freeze["deciding"][5])]


def slice_macros(a):
    """Each system's share correct on the primary questions of a slice, and the baseline's on the same questions."""
    macros = {}
    versions = [v for v in SLICE_VERSIONS if a.has(v)]
    for cond in SLICE_CONDITIONS:
        key = camel(cond.replace("=", "-"))
        for v in versions:
            c = a.comparisons.get(f"{v},{BASELINE}@primary@{cond}")
            if c is None or c["n"] == 0:
                continue
            macros[f"Slice{camel(v)}{key}"] = pct(c["firstCorrect"] / c["n"], 0)
            macros[f"Slice{camel(BASELINE)}{key}"] = pct(c["secondCorrect"] / c["n"], 0)
            macros[f"SliceN{key}"] = str(c["n"])
    # Plain dated chunks on the stale container, for the text only: the wrong clock with nothing to correct it.
    for v in ("rag-new", "rag-history-new"):
        for cond in ("staleContainer=true", "staleContainer=false"):
            c = a.comparisons.get(f"{v},{BASELINE}@primary@{cond}")
            if c and c["n"]:
                macros[f"Slice{camel(FAST_NAMES.get(v, v))}{camel(cond.replace('=', '-'))}"] = pct(c["firstCorrect"] / c["n"], 0)
    return macros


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
        "The LLM judge against the author's blind grades by hand. The answers graded by hand were drawn from three groups: those "
        "the judge called incorrect, those it called correct where another system answered the same question wrongly, and those "
        "it called correct where every system was right. Rows are the judge's verdict, columns the hand grade. Each cell counts "
        "the grades as drawn, and in brackets weights each graded answer by how many answers of its group it stands for, which "
        "estimates the table over every answer of the run."
    )
    return float_table("table", "tab:agreement", caption, "@{}lCC@{}", ["LLM judge", "Hand: correct", "Hand: incorrect"], rows, width="\\columnwidth")


def reading_rows(pooled_home):
    s = pooled_home["statements"]
    rows = [("Statements of a decision's value read, all", s["all"])]
    for key, words in (("chat", "in chat"), ("meeting", "in a meeting"), ("document", "in a document")):
        rows.append((f"\\quad {words}", s["byPlace"][key]))
    for key, words in (("first", "the first statement"), ("same", "a change in the same words"), ("other", "a paraphrased change"), ("reference", "a change by reference only")):
        rows.append((f"\\quad {words}", s["byWording"][key]))
    return rows


def ratio(entry):
    if entry is None or not entry.get("n"):
        return "n/a"
    share = entry["hits"] / entry["n"]
    interval = entry.get("interval")
    ci = f" [{interval['low']:.2f}, {interval['high']:.2f}]" if interval else ""
    return f"{share:.2f}{ci} ({entry['hits']} of {entry['n']})"


def ingest(homes):
    """What preparing the homes cost, for each kind of linking, from each home's prepared.json."""
    out = {}
    for linking in ("on", "off"):
        files = sorted(glob.glob(os.path.join(homes, "*", f"{linking}.prepared.json")))
        if files:
            rows = [json.load(open(f)) for f in files]
            out[linking] = {"homes": len(rows), "usd": sum(r["costUsd"] for r in rows)}
    return out


def break_even(ingested, a):
    """The questions to one workspace after which ingest and answering with timeline-full cost less than the other system."""
    if not ingested.get("on"):
        return {}
    per_ws = ingested["on"]["usd"] / ingested["on"]["homes"]
    out = {}
    for other in ("rag-wide", "read-all"):
        if a.has(other) and a.has("timeline-full"):
            saving = a.time[other]["meanUsd"] - a.time["timeline-full"]["meanUsd"]
            out[other] = "never" if saving <= 0 else f"{math.ceil(per_ws / saving)}"
    return out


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


def numbers(a, freeze, reading, ingested, pilot=None, pilot_before=None, pilot_after=None):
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
    for other, value in break_even(ingested, a).items():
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
    ingested = ingest(args.homes) if args.homes else {}
    os.makedirs(args.out, exist_ok=True)
    files = {"agreement": agreement_table(a)}
    pilot = Analysis(args.pilot) if args.pilot else None
    pilot_before, pilot_after = load(args.pilot_reading_before), load(args.pilot_reading_after)
    files["numbers"] = numbers(a, freeze, reading, ingested, pilot, pilot_before, pilot_after)
    if args.answers and args.workspaces:
        files["numbers"] += "".join(f"\\newcommand{{\\{k}}}{{{v}}}\n" for k, v in record_route(args.answers, args.workspaces).items())
    if args.spend_root:
        spent = spend(args.spend_root)
        files["numbers"] += "".join(f"\\newcommand{{\\Spend{camel(k)}}}{{{v:.0f}}}\n" for k, v in spent.items())
        files["numbers"] += f"\\newcommand{{\\TotalSpend}}{{{spent['total']:.0f}}}\n"
    files["numbers"] += "".join(f"\\newcommand{{\\{k}}}{{{v}}}\n" for k, v in sorted(slice_macros(a).items()))
    if args.causes:
        for version, counts in load(args.causes)["counts"].items():
            for cause in ("wrong", "not shown", "not among the hits", "old value", "other"):
                files["numbers"] += f"\\newcommand{{\\Causes{camel(version)}{camel(cause.replace(' ', '-'))}}}{{{counts[cause]}}}\n"
    for name, text in files.items():
        with open(os.path.join(args.out, f"{name}.tex"), "w") as f:
            f.write(text)
    print(f"wrote {', '.join(sorted(files))} to {args.out}")


if __name__ == "__main__":
    main()

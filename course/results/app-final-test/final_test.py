"""
The final test of the app's new answer path against the app as it was, read from the raw files with Python's standard library alone.

Each app answered every question of each workspace by its own `product` path, on homes it prepared itself. An answer counts as right
only when it has no error and the AI grader's verdict on it is "correct"; a question with no answer or no verdict counts as wrong for
that app, and the count of such is reported. The four conditions are those of the freeze file this script's hash is pinned in.

usage: python3 -I final_test.py --old <answers.jsonl> --new <answers.jsonl> --workspaces <dir holding team-<seed> folders>
                                --seeds <first>-<last> --out <dir> [--old-homes <dir> --new-homes <dir>]
The grades are read from <answers>.grades.jsonl beside each answers file.
"""

import argparse
import json
import math
import os
import random
import statistics

BOOTSTRAP_SEED = 20261213
BOOTSTRAP_RESAMPLES = 10_000
Z95 = 1.959963984540054
VERSION = "product"
# The conditions, as the freeze fixes them.
BAR = 0.85
BAR_LOW = 0.80
LEAD = 0.20
ALPHA = 0.05
HARM_LOW = -0.02
SLOWER_MS = 300
P95_MS = 8_000


def lines_of(file):
    with open(file, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def latest(rows):
    """A later line for the same workspace, question and version takes the place of an earlier one, as the evaluation reads them."""
    kept = {}
    for row in rows:
        if row.get("version") == VERSION:
            kept[(row["workspace"], row["questionId"])] = row
    return kept


def questions_of(workspaces_dir, seeds):
    questions = []
    for seed in seeds:
        folder = os.path.join(workspaces_dir, f"team-{seed}")
        with open(os.path.join(folder, "workspace.json"), encoding="utf-8") as handle:
            name = json.load(handle)["name"]
        with open(os.path.join(folder, "questions.json"), encoding="utf-8") as handle:
            for question in json.load(handle):
                labels = question.get("labels") or {}
                questions.append(dict(workspace=name, id=question["id"], kind=question["kind"], primary=labels.get("primary") is True))
    return questions


def outcomes(answers_file, questions):
    """For each question, whether the app answered it right, and the answer itself (None where it gave none)."""
    answers = latest(lines_of(answers_file))
    grades_file = f"{answers_file}.grades.jsonl"
    grades = latest(lines_of(grades_file)) if os.path.exists(grades_file) else {}
    right, missing, ungraded, failed = {}, 0, 0, 0
    for question in questions:
        key = (question["workspace"], question["id"])
        answer = answers.get(key)
        grade = grades.get(key)
        if answer is None:
            missing += 1
        elif answer.get("error") is not None:
            failed += 1
        elif grade is None:
            ungraded += 1
        right[key] = answer is not None and answer.get("error") is None and grade is not None and grade["verdict"] == "correct"
    return right, answers, dict(missing=missing, failed=failed, ungraded=ungraded)


def wilson(correct, n):
    if n == 0:
        return None
    p = correct / n
    centre = (p + Z95 * Z95 / (2 * n)) / (1 + Z95 * Z95 / n)
    half = Z95 * math.sqrt(p * (1 - p) / n + Z95 * Z95 / (4 * n * n)) / (1 + Z95 * Z95 / n)
    return dict(low=centre - half, high=centre + half)


def percentile(values, share):
    ordered = sorted(values)
    place = share * (len(ordered) - 1)
    below = math.floor(place)
    above = math.ceil(place)
    return ordered[below] + (ordered[above] - ordered[below]) * (place - below)


def bootstrap_over_workspaces(cells, statistic):
    """The 95% percentile interval of a statistic of per-workspace cells, drawing whole workspaces again with a fixed seed."""
    draw = random.Random(BOOTSTRAP_SEED)
    names = sorted(cells)
    values = []
    for _ in range(BOOTSTRAP_RESAMPLES):
        drawn = [cells[draw.choice(names)] for _ in names]
        values.append(statistic(drawn))
    return dict(low=percentile(values, 0.025), high=percentile(values, 0.975))


def binomial_two_sided(smaller, n):
    """The exact two-sided p of a McNemar test: twice the chance of at most `smaller` of `n` discordant pairs, at most 1."""
    if n == 0:
        return 1.0
    tail = sum(math.comb(n, k) for k in range(smaller + 1)) / 2**n
    return min(1.0, 2 * tail)


def accuracy(right, questions):
    n = len(questions)
    correct = sum(1 for q in questions if right[(q["workspace"], q["id"])])
    return correct, n


def per_workspace(questions, value):
    cells = {}
    for q in questions:
        cells.setdefault(q["workspace"], []).append(value(q))
    return cells


def times(answers, questions):
    keys = {(q["workspace"], q["id"]) for q in questions}
    return [a["retrievalMs"] + a["ms"] for key, a in answers.items() if key in keys and a.get("error") is None]


def prepared_costs(homes):
    if homes is None or not os.path.isdir(homes):
        return None
    costs, seconds = [], []
    for root, _dirs, files in os.walk(homes):
        for file in files:
            # The home each app answers on: the old app's `on`, beside which it keeps `on.prepared.json`, and the new one's single home.
            if file in ("prepared.json", "on.prepared.json"):
                with open(os.path.join(root, file), encoding="utf-8") as handle:
                    prepared = json.load(handle)
                if prepared.get("costUsd") is not None:
                    costs.append(prepared["costUsd"])
                seconds.append(prepared.get("seconds", 0))
    if not costs:
        return None
    return dict(homes=len(costs), meanUsd=statistics.mean(costs), totalUsd=sum(costs), meanSeconds=statistics.mean(seconds))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--old", required=True)
    parser.add_argument("--new", required=True)
    parser.add_argument("--workspaces", required=True)
    parser.add_argument("--seeds", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--old-homes")
    parser.add_argument("--new-homes")
    args = parser.parse_args()
    first, last = (int(part) for part in args.seeds.split("-"))
    seeds = list(range(first, last + 1))
    questions = questions_of(args.workspaces, seeds)
    primary = [q for q in questions if q["primary"]]
    harm = [q for q in questions if q["kind"] not in ("changed", "history")]
    old_right, old_answers, old_gaps = outcomes(args.old, questions)
    new_right, new_answers, new_gaps = outcomes(args.new, questions)
    key = lambda q: (q["workspace"], q["id"])

    # (1) The bar.
    new_correct, n_primary = accuracy(new_right, primary)
    old_correct, _ = accuracy(old_right, primary)
    new_acc = new_correct / n_primary
    new_cells = per_workspace(primary, lambda q: new_right[key(q)])
    pooled = lambda drawn: sum(sum(cell) for cell in drawn) / sum(len(cell) for cell in drawn)
    by_wilson = wilson(new_correct, n_primary)
    by_workspaces = bootstrap_over_workspaces(new_cells, pooled)
    bar_low = min(by_wilson["low"], by_workspaces["low"])
    bar = dict(correct=new_correct, n=n_primary, accuracy=new_acc, wilson=by_wilson, overWorkspaces=by_workspaces, low=bar_low,
               met=new_acc >= BAR and bar_low >= BAR_LOW)

    # (2) The lead over the old app on the primary questions.
    wins = sum(1 for q in primary if new_right[key(q)] and not old_right[key(q)])
    losses = sum(1 for q in primary if old_right[key(q)] and not new_right[key(q)])
    difference = (new_correct - old_correct) / n_primary
    p = binomial_two_sided(min(wins, losses), wins + losses)
    lead = dict(new=new_correct, old=old_correct, n=n_primary, difference=difference, wins=wins, losses=losses, p=p,
                met=difference >= LEAD and p < ALPHA)

    # (3) No harm on the questions that are neither changed nor history: the paired difference's 95% interval, the lower of two.
    harm_new, n_harm = accuracy(new_right, harm)
    harm_old, _ = accuracy(old_right, harm)
    harm_wins = sum(1 for q in harm if new_right[key(q)] and not old_right[key(q)])
    harm_losses = sum(1 for q in harm if old_right[key(q)] and not new_right[key(q)])
    harm_difference = (harm_new - harm_old) / n_harm
    paired = per_workspace(harm, lambda q: int(new_right[key(q)]) - int(old_right[key(q)]))
    harm_boot = bootstrap_over_workspaces(paired, lambda drawn: sum(sum(cell) for cell in drawn) / sum(len(cell) for cell in drawn))
    # A paired Wald interval on the discordant pairs.
    variance = ((harm_wins + harm_losses) / n_harm - harm_difference**2) / n_harm
    wald = dict(low=harm_difference - Z95 * math.sqrt(max(variance, 0)), high=harm_difference + Z95 * math.sqrt(max(variance, 0)))
    harm_low = min(harm_boot["low"], wald["low"])
    no_harm = dict(new=harm_new, old=harm_old, n=n_harm, difference=harm_difference, wins=harm_wins, losses=harm_losses,
                   overWorkspaces=harm_boot, pairedWald=wald, low=harm_low, met=harm_low >= HARM_LOW)

    # (4) Time, over every answer without an error, the search included.
    new_times, old_times = times(new_answers, questions), times(old_answers, questions)
    new_median, old_median = statistics.median(new_times), statistics.median(old_times)
    new_p95 = percentile(new_times, 0.95)
    time = dict(newMedianMs=new_median, oldMedianMs=old_median, newP95Ms=new_p95, oldP95Ms=percentile(old_times, 0.95),
                met=new_median <= old_median + SLOWER_MS and new_p95 <= P95_MS)

    kinds = sorted({q["kind"] for q in questions})
    by_kind = {}
    for kind in kinds:
        chosen = [q for q in questions if q["kind"] == kind]
        by_kind[kind] = dict(n=len(chosen), new=accuracy(new_right, chosen)[0], old=accuracy(old_right, chosen)[0])
    every_new, n_all = accuracy(new_right, questions)
    every_old, _ = accuracy(old_right, questions)

    def money(answers):
        costs = [a["costUsd"] for a in answers.values() if a.get("costUsd") is not None]
        tokens = [a["inputTokens"] for a in answers.values() if a.get("inputTokens") is not None]
        return dict(meanUsd=statistics.mean(costs) if costs else None, totalUsd=sum(costs), meanInputTokens=statistics.mean(tokens) if tokens else None,
                    fromRecord=sum(1 for a in answers.values() if a.get("fromRecord")), notRecorded=sum(1 for a in answers.values() if a.get("notRecorded")))

    report = dict(
        seeds=[first, last],
        questions=dict(all=len(questions), primary=n_primary, harm=n_harm),
        gaps=dict(old=old_gaps, new=new_gaps),
        bar=bar, lead=lead, noHarm=no_harm, time=time,
        ruleMet=bar["met"] and lead["met"] and no_harm["met"] and time["met"],
        reported=dict(everyQuestion=dict(n=n_all, new=every_new, old=every_old), byKind=by_kind,
                      money=dict(new=money(new_answers), old=money(old_answers)),
                      prepare=dict(new=prepared_costs(args.new_homes), old=prepared_costs(args.old_homes))),
        bootstrap=dict(seed=BOOTSTRAP_SEED, resamples=BOOTSTRAP_RESAMPLES),
    )
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "final-test.json"), "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
        handle.write("\n")
    pct = lambda value: f"{100 * value:.1f}%"
    lines = [
        f"questions: {len(questions)} in all, {n_primary} primary, {n_harm} neither changed nor history",
        f"gaps: old {old_gaps}, new {new_gaps}",
        f"(1) bar: new {new_correct}/{n_primary} = {pct(new_acc)}, low {pct(bar_low)} (Wilson {pct(by_wilson['low'])}, workspaces {pct(by_workspaces['low'])}): {'met' if bar['met'] else 'NOT met'}",
        f"(2) lead: new {pct(new_acc)} vs old {pct(old_correct / n_primary)}, difference {100 * difference:+.1f} points, {wins} won {losses} lost, exact McNemar p {p:.3g}: {'met' if lead['met'] else 'NOT met'}",
        f"(3) no harm: new {harm_new}/{n_harm} vs old {harm_old}/{n_harm}, difference {100 * harm_difference:+.2f} points, {harm_wins} won {harm_losses} lost, low {100 * harm_low:+.2f} points (workspaces {100 * harm_boot['low']:+.2f}, paired Wald {100 * wald['low']:+.2f}): {'met' if no_harm['met'] else 'NOT met'}",
        f"(4) time: median new {new_median:.0f} ms vs old {old_median:.0f} ms, p95 new {new_p95:.0f} ms: {'met' if time['met'] else 'NOT met'}",
        f"rule {'MET' if report['ruleMet'] else 'NOT MET'}",
    ]
    for kind, cell in by_kind.items():
        lines.append(f"  {kind:14s} n {cell['n']:4d}  new {pct(cell['new'] / cell['n'])}  old {pct(cell['old'] / cell['n'])}")
    text = "\n".join(lines) + "\n"
    with open(os.path.join(args.out, "final-test.txt"), "w", encoding="utf-8") as handle:
        handle.write(text)
    print(text, end="")


if __name__ == "__main__":
    main()

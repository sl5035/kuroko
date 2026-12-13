"""
Writes freeze.json before any fresh workspace exists: what the final test runs, on what, and how it is judged, with the hashes of the
files that decide it. Refuses to write once a workspace of the final seeds exists. usage: python3 -I write_freeze.py <new commit>
"""

import hashlib
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OLD = os.path.join(os.environ["ROOT"], "worktrees/dev-read")
NEW = os.path.join(os.environ["ROOT"], "worktrees/remove-text-timeline")
APP = os.path.dirname(HERE)


def sha256(path):
    with open(path, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest()


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True, text=True).stdout.strip()


def main():
    new_commit = sys.argv[1]
    if os.path.exists(os.path.join(HERE, "ws")) or os.path.exists(os.path.join(NEW, "packages/evals/generated/team-test")):
        sys.exit("a fresh workspace exists already: the freeze must come first")
    old_commit = git(OLD, "rev-parse", "HEAD")
    if git(NEW, "rev-parse", "HEAD") != git(NEW, "rev-parse", new_commit):
        sys.exit(f"{NEW} is not at {new_commit}")
    if git(NEW, "status", "--short") or git(OLD, "status", "--short"):
        sys.exit("a worktree has changes")
    scoring = {side: git(repo, "rev-parse", "HEAD:packages/evals/src/scoring") for side, repo in (("old", OLD), ("new", NEW))}
    with open(os.path.join(APP, "practice-final/vs-base/final-test.json"), encoding="utf-8") as handle:
        practice = json.load(handle)
    freeze = {
        "question": "Does the new answer path answer the team questions better than the app as it was, on 20 workspaces no run has seen?",
        "old": {
            "commit": old_commit,
            "what": "dev as it was: 12 hits, the text-read fact timeline, decision records",
            "prepare": "pnpm eval prepare --linking on (one home a workspace, units read for facts)",
            "answers": "pnpm eval answers --versions product, on the home that links by meaning",
        },
        "new": {
            "commit": git(NEW, "rev-parse", new_commit),
            "branch": "chore/remove-text-timeline, on feature/rank-by-notes, feature/chunk-notes and feature/deeper-evidence",
            "prepare": "pnpm eval prepare (one home a workspace, waits for every note)",
            "answers": "pnpm eval answers --versions product",
        },
        "workspaces": {
            "seeds": [3001, 3020],
            "command": "pnpm eval generate team test --chatter 2000 --seeds 3001-3020, at the new commit",
            "set": "the test half of every wording pool and the test themes, as the test seeds 2001-2020 were drawn",
            "kept apart": "no workspace of a seed of 3000 or above existed on this Mac before this file; practice is 1001-1008",
            "generator checked": "at the new commit, practice 1001-1008 and test 2001-2002 by --seeds are identical by file hashes to the old commit's",
            "both apps load": "the same copied folders, final/ws/team-<seed>",
        },
        "rule": {
            "questions": "84 a workspace; primary = labels.primary; harm set = kind neither changed nor history",
            "right": "an answer with no error whose grade is correct; a question with no answer, an error or no grade counts wrong",
            "1 bar": "new >= 85% of the primary questions, and the low end of its 95% interval >= 80%, the lower of Wilson and a workspace bootstrap",
            "2 lead": "new - old >= 20 points on the primary questions, exact two-sided McNemar p < 0.05",
            "3 no harm": "on the harm set, the low end of the paired difference's 95% interval >= -2 points, the lower of a workspace bootstrap and a paired Wald interval",
            "4 time": "median of retrievalMs + ms over answers with no error: new <= old + 300 ms, and new p95 <= 8000 ms",
            "met": "all four",
            "bootstrap": {"seed": 20261213, "resamples": 10000},
        },
        "grading": {
            "grader": "claude-sonnet-5-5, by packages/evals/src/scoring/grade.ts",
            "grade.ts sha256": {"old": sha256(os.path.join(OLD, "packages/evals/src/scoring/grade.ts")),
                                "new": sha256(os.path.join(NEW, "packages/evals/src/scoring/grade.ts"))},
            "scoring folder tree": scoring,
            "how": "each app's answers graded by its own checkout; the scoring code is the same tree at both commits",
        },
        "running": {
            "script": "final/run.sh generate, prepare, answers, grade, test",
            "layout": "both apps answer at the same time, five processes each, four workspaces a process, 4 questions at a time",
            "errors": "the answers stage may be run again, which re-asks only answers that ended in an error; nothing else is re-asked",
            "nothing changes": "no code, prompt, setting or script changes after this file; a failure of the run itself is reported, not fixed silently",
        },
        "files": {
            "final_test.py": sha256(os.path.join(HERE, "final_test.py")),
            "run.sh": sha256(os.path.join(HERE, "run.sh")),
        },
        "money": {
            "cap": 1000,
            "spent before": 74.09,
            "limits": {"prepare old": 15, "prepare new": 10, "answers old": "5 x 6", "answers new": "5 x 8", "grade": "8 + 8"},
        },
        "practice": {
            "commit": "ab035a380577c4801f0157cfeb0ae7d3e25f33b6",
            "against": "baseline at 7e7dc3c7 on practice 1001-1008",
            "primary": f"{practice['bar']['correct']}/{practice['bar']['n']}",
            "lead points": round(100 * practice["lead"]["difference"], 1),
            "harm": f"{practice['noHarm']['new']} vs {practice['noHarm']['old']} of {practice['noHarm']['n']}",
            "median ms": [practice["time"]["newMedianMs"], practice["time"]["oldMedianMs"]],
            "met": practice["ruleMet"],
        },
    }
    if git(NEW, "rev-parse", new_commit) != freeze["practice"]["commit"]:
        changed = git(NEW, "diff", "--stat", freeze["practice"]["commit"], new_commit, "--", "packages/core/src/answer", "packages/core/src/index",
                      "packages/core/src/ingest/notes.ts", "packages/evals/src/scoring", "packages/evals/src/answers", "packages/evals/src/prepare")
        freeze["practice"]["answer path changed since"] = changed or "nothing"
    path = os.path.join(HERE, "freeze.json")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(freeze, handle, indent=2)
        handle.write("\n")
    with open(os.path.join(HERE, "freeze.sha256"), "w", encoding="utf-8") as handle:
        handle.write(f"{sha256(path)}  freeze.json\n")
    print(open(os.path.join(HERE, "freeze.sha256")).read(), end="")


if __name__ == "__main__":
    main()

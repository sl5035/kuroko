# Course project

Kuroko is a final project for COMS E6998-007 at Columbia University, Fall 2026. This folder holds the project's writing and the runs it reports. The rest of the repository is the product.

Start with the report, [report/report.pdf](report/report.pdf). The tutorial, [timeline-comparison.md](timeline-comparison.md), gives every command of the runs, what they cost and what to do when a step fails. The two [notebooks](notebooks/) show the main results from the kept files, and GitHub shows them with their outputs.

## The result

The report asks how an LLM's context should be built so that answers stay current when a team's decisions change. Seven systems answered the same questions on 20 made-up team workspaces. The rule, the comparisons and our predictions were fixed before the workspaces were generated. Every system answers with one call to the same model and differs only in what it is shown. On the 720 primary questions, which ask for a decision's value now, after it changed, this is the share each system answered right, as an LLM judge graded it:

| System | What the answer model is shown | Right |
|---|---|---|
| `decision-index` | Up to 12,000 characters of chunks, ranked by short notes a small model wrote, when the sources were read, on what each chunk settles | 91.0% |
| `rag-wide` | As `rag-lines`, with 24 hits and a second search for newer texts. The best retrieval baseline | 72.4% |
| `timeline-wide` | `rag-wide`'s evidence with the fact timeline's records of each decision | 70.4% |
| `rag-lines` | As `rag`, with each issue's change log and the day each line was written | 57.5% |
| `timeline` | `rag`'s hits with the fact timeline's records of each decision | 54.2% |
| `rag` | Plain RAG: the top 8 hits of hybrid search, each dated by the document or thread that holds it | 53.8% |
| `read-all` | The whole workspace in one prompt, which works only while a workspace fits | 97.6% |

In the runs' files and in [timeline-comparison.md](timeline-comparison.md), `rag` is `rag-new`, `timeline` is `timeline-full` and `timeline-wide` is `wide-full`. The other four names are the same. The presentation's run, in [`results/answers-presentation/`](results/answers-presentation/), has versions of its own called `rag` and `timeline`, which are not these.

- **The first verdict held.** The decision index beat the best retrieval baseline by 18.6 points (148 questions won, 14 lost) and the fact timeline by 36.8 points, and passed both of its checks of no harm.
- **The second verdict did not hold.** The fact timeline did not beat plain RAG (52 questions won, 49 lost), and it failed its check on facts that never changed, with 5 losses and no wins.
- Both verdicts came out as predicted. The run cost $132.51 under a cap of $150.
- Rebuilt around the decision index and without the timeline, the app answered 90.8% of the primary questions on 20 more workspaces no run had seen, against 35.1% for the app before it ([result](results/app-final-test/result.md)).

## What is here

| Path | What it holds |
|---|---|
| [`report/`](report/) | The final report: `report.pdf`, its LaTeX source, the scripts that write its tables from the runs' files, and the test that checks they still do. [`related-work-verified.md`](report/related-work-verified.md) records how each related-work paper the report cites, and each figure it quotes from one, was checked against the paper itself |
| [`timeline-comparison.md`](timeline-comparison.md) | The tutorial: what was compared, the result, the commands of a small run and of the full runs, how to build the report, and what to do when a step fails |
| [`notebooks/`](notebooks/) | Two Jupyter notebooks, saved with their outputs: the fresh comparison and the app's final test, read from the kept files |
| [`results/fresh-comparison/`](results/fresh-comparison/) | The report's main result: plain RAG, line-level dates, a wider search, the fact timeline and the decision index, compared on 20 workspaces made after the rule was written. Its freeze, answers, grades, analysis and the record of spend |
| [`results/timeline-comparison/`](results/timeline-comparison/) and [`results/timeline-comparison-freeze.json`](results/timeline-comparison-freeze.json) | The first test of the fact timeline against search: answers, grades, evidence, analysis, and the settings frozen before its test |
| [`results/decision-index/`](results/decision-index/) | The follow-up, an index used only to find: its script, its freeze, answers, grades, analysis and the looks made after its test |
| [`results/app-final-test/`](results/app-final-test/) | The final test: the app rebuilt around the index against the app as it was, on 20 workspaces no run had seen. Its freeze, scripts, answers, grades, analysis and the result, in `result.md` |
| [`results/answers-presentation/`](results/answers-presentation/) | The run shown in the presentation, with its practice runs |
| [`proposal/`](proposal/) and [`presentation/`](presentation/) | The proposal and the presentation's slides |

The evaluation's commands are part of the product's code, in `packages/evals`. [command-line.md](../docs/command-line.md) gives every option.

## The proposal and what was built

Each row is a part the [proposal](proposal/proposal.pdf) promised. Paths that start with `packages/` or `apps/` are from the repository's root. The report's Appendix D, "Changes from the Proposal" ([report.pdf](report/report.pdf)), gives the reasons in full.

| Promised | Now | Where, or why |
|---|---|---|
| A record of every update, and a search index | Built | `packages/core/src/ingest/`, `store/` and `index/` |
| A fact timeline of the tracker's own record | Built | `packages/core/src/ledger/` |
| A fact timeline of changes a model reads from conversation | Built, tested, then removed from the app | It did not beat plain RAG, and the decision index beat it ([Appendix D](report/report.pdf)) |
| A quick answer, and a deeper search | Built | `packages/core/src/answer/`, `fastPath.ts` and `slowPath.ts` |
| A check of the answer, which would make "not recorded" more reliable | The check built, that hypothesis dropped | A second model checks each line, in `packages/core/src/answer/claimCheck.ts`. Without a check the model already said "not recorded" on all 40 unanswerable questions |
| The on-screen app, a stretch goal | Built | `apps/desktop/` |
| 12 projects written by a model, with 560 test questions | Changed | Team workspaces from hand-written templates, which keep the gold answers exact: `packages/evals/src/generate/team/` |
| Six versions compared with McNemar tests, intervals and a chart of accuracy against time | Built and run | `packages/evals/src/analysis/`. The presentation's run in [`results/answers-presentation/`](results/answers-presentation/) holds five of them, and the first test ran the deeper search as `agent` |
| An AI grader checked against 200 grades by hand | Done | `results/timeline-comparison/test.jsonl.hand.jsonl`: Cohen's kappa 0.99 |
| Search models on the laptop | Changed | Cloud embeddings, since no model runs on the Mac |
| A demo that replays a meeting | Changed | The app was shown live in the presentation |
| A test on company data, a stretch goal | Not done | The study uses made-up workspaces only |

## Check the results without keys

These commands check the fresh comparison, and every table of the report, from the kept files. None calls a model, so none needs a key. Run them from the root of a checkout once `pnpm install` has run, with Python 3 for the scripts. What they write goes into the folder `K` names, except the workspaces, which go where the generator writes them, and an older checkout beside this one. The last paragraph removes both. Each step says what it prints when the kept files are reproduced.

Decompress the answers, the judge's grades and what each question's search found:

```
R=course/results/fresh-comparison
K=$HOME/kk-check && mkdir -p $K
for x in "" .grades.jsonl .evidence.jsonl; do gunzip -c $R/fresh.jsonl$x.gz > $K/fresh.jsonl$x; done
```

Generate the 20 workspaces again from their seeds, which takes a few seconds, and check them against the kept hashes. The last command prints 0 when all 160 files match:

```
pnpm eval generate team test --chatter 2000 --seeds 4001-4020
ln -sfn $PWD/packages/evals/generated/team-test/chatter-2000 $K/ws
(cd $K && shasum -a 256 -c $OLDPWD/$R/ws.sha256 | grep -vc ': OK$')
```

`recompute.py` uses only Python's standard library and none of the repository's code. It works out the accuracies, the deciding comparisons, the checks of no harm and the median times from the raw files. `cmp` prints nothing when its output is the kept one:

```
python3 -I $R/recompute.py $K/fresh.jsonl $K/ws $R/freeze.json > $K/recompute-output.txt
cmp $K/recompute-output.txt $R/recompute-output.txt
```

`analyze` runs with the freeze's comparisons at the commit the freeze names, `e8d11d8c`. The evaluation on later commits no longer knows `timeline-full` and `wide-full`, the runs' names for `timeline` and `timeline-wide`, since the fact timeline read from text was taken out of the app after the study. The loop prints nothing when all ten files `analyze` writes are the kept ones:

```
git worktree add ../kk-harness e8d11d8c && (cd ../kk-harness && pnpm install)
ws() { for s in "$@"; do printf -- '--workspace\n%s/ws/team-%s\n' "$K" "$s"; done; }
Z=$PWD/$R/freeze.json
(cd ../kk-harness && pnpm eval analyze $K/fresh.jsonl $(ws {4001..4020}) --out $K/analysis \
  $(node -p "const f = require('$Z'); [...f.deciding.map((c) => '--deciding ' + c), ...[...f.noHarm, ...f.reported].map((c) => '--compare ' + c)].join(' ')"))
for f in $K/analysis/*; do cmp $f $R/${f##*/}; done
```

`fresh.py` writes the report's tables of the fresh comparison from the kept files, and the loop prints nothing when they are the committed ones. `examples.py` writes the examples of the report's last appendix from `examples.json`. Its `gather` step wrote that file from the workspaces and from the data folders that the tutorial's `prepare` step makes, which calls models, and checked each prompt against the hash the run recorded, so the check below runs only `write`. The test beside them runs every script of the report on the kept results in the same way, and prints `OK` after 10 tests:

```
python3 course/report/fresh.py --result $R --out $K/tables
python3 course/report/examples.py write --result $R --out $K/tables
for f in $K/tables/*.tex; do cmp $f course/report/tables/${f##*/}; done
python3 -m unittest discover -s course/report -p "test_*.py"
```

The notebooks need Jupyter and matplotlib, which [notebooks/requirements.txt](notebooks/requirements.txt) names. To run them again in an environment of their own, writing the copies they run into `K` and leaving the committed ones as they are:

```
python3 -m venv $K/venv && $K/venv/bin/pip install -r course/notebooks/requirements.txt
$K/venv/bin/jupyter nbconvert --to notebook --execute --output-dir $K/notebooks course/notebooks/*.ipynb
```

To open them instead, run `$K/venv/bin/jupyter lab course/notebooks`. When you are done, `rm -r packages/evals/generated` removes the workspaces, which the repository never keeps, and `git worktree remove ../kk-harness` the older checkout.

# The timeline comparison

Kuroko keeps a fact timeline that records when each of a team's facts was true. The timeline comparison asks whether answers drawn with it beat search over the same data (RAG) when a team's decisions change. Each version of the answerer is shown its own evidence for the same questions on the same made-up team workspaces: the hits of a search, a wider search, the whole workspace, the hits with the timeline's records and marks, or the app's own answer. An AI grader marks each answer against the gold answer the generator holds, and `course/results/timeline-comparison-freeze.json` fixed the versions, the seeds, the deciding comparisons and the rule before any test workspace existed. This page gives the result, the commands of a small run on one practice workspace and of the full run the freeze file fixes, with the time and the money each takes. Its last section is a follow-up on the same test workspaces, the decision index. [command-line.md](../docs/command-line.md) gives every option.

## The result

The run on the 20 test workspaces met neither reading of the freeze's rule. On the 720 primary questions, `timeline-full` answered 53.9% and lost to `rag-wide` (71.9%) by 18.1 points, 29 questions won against 159 lost. `wide-full`, the timeline's records over `rag-wide`'s own search, answered 69.9%, 2.1 points behind (Holm p 0.096). The one deciding comparison the timeline won is `wide-full` against `rag-wide` where the newest statement was not among the 8 hits every version shares: 5.9 points ahead (Holm p 0.003). `read-all`, the whole workspace in the prompt, answered 99.7% on the ten workspaces it ran on, at a median of 1.19 s.

- **The wrong clock is real.** Chunks dated by their document's last save answered 1% of the questions whose document was saved again after the change, against 39% where it was not. Line days, worked out by code from a document's stored versions with no model, held `rag-lines` at 36%. `timeline-full`, shown the hits without line days, answered 16%.
- **The reading at ingest missed most statements.** It kept 0.46 of the statements of a decision's value, 0.27 of those in documents. Linking precision was 0.86 and recall 0.84. Where the reading missed a change, the record said the old value was the latest read, and the answer model followed the record over the excerpts beside it.
- **The route with no model** answered 30 of the 140 plain questions about one issue, all correctly, at a median of 2 ms.

An independent script, `recompute.py` in the results, recomputed every deciding comparison and both harm checks from the raw files and matched them all. The AI grader agreed with 200 blind grades by hand on 199 (Cohen's kappa 0.99). The one it called incorrect gave the gold value and added an exception the gold answer does not hold.

The results are in `course/results/timeline-comparison/`: the answers, grades and evidence compressed with gzip, the analysis, the reading's measurement against the generator's truth, the causes of wrong answers on the primary questions, the independent recomputation, and an exploratory look at the stale-container questions. Decompress the three answer files with `gunzip -k` before `analyze` or `hand-grade` reads them.

## Before you start

Run every command from the root of a checkout once `pnpm install` has run. To repeat the frozen run, check out the commit that added the freeze file. It changes nothing but that file from the commit the file names in `commit`. That commit is older than the `course` folder, so there the freeze file is still `packages/evals/results/timeline-comparison-freeze.json`, as the full run's commands below have it.

```
git switch --detach $(git log --diff-filter=A --format=%H -1 -- packages/evals/results/timeline-comparison-freeze.json)
```

`prepare` and `answers` call OpenAI with the key in `OPENAI_API_KEY`, and hand it to the cores they start over each core's socket, so no home ever holds it. `grade` calls Anthropic with the key in `ANTHROPIC_API_KEY`. `generate`, `analyze`, `reading` and `hand-grade` call no model and read no key. A key is never typed into a command. Run these, paste each key and press Return: the key is neither shown nor kept in the shell's history.

```
read -rs OPENAI_API_KEY && export OPENAI_API_KEY
read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
```

## A small run

One practice workspace and four versions, in about half an hour and for about $3.50. It shows that every command works and gives a first look. It decides nothing: the workspace has 36 primary questions, and the analysis draws its intervals over whole workspaces.

```
pnpm eval generate team practice --chatter 2000
W=packages/evals/generated/team-practice/chatter-2000/team-1001
pnpm eval prepare --workspace $W --homes ~/kk-study/homes --linking both --limit-usd 1
pnpm eval answers --workspace $W --homes ~/kk-study/homes --versions rag-wide,same-layout,timeline-full,wide-full \
  --out ~/kk-study/small/small.jsonl --concurrency 8 --limit-usd 4
pnpm eval grade ~/kk-study/small/small.jsonl --workspace $W
pnpm eval analyze ~/kk-study/small/small.jsonl --workspace $W --out ~/kk-study/small/analysis --primary-versus rag-wide --draw 40
pnpm eval reading --workspace $W --homes ~/kk-study/homes --out ~/kk-study/small/reading
pnpm eval hand-grade ~/kk-study/small/small.jsonl --workspace $W --drawn ~/kk-study/small/analysis/analysis-small.hand-draw.jsonl
```

- `generate` writes the eight practice workspaces, seeds 1001 to 1008, in seconds. The same seed writes the same bytes. Each workspace holds about 1,900 units of chat, meetings, documents and tracker items, and 84 questions with gold answers. 36 of them are primary: they ask for a decision's value now, after it changed.
- `prepare` has a core read the workspace into two homes, data folders that are kept: `on`, where a decision is linked to its topic by meaning, and `off`, where it is not. It puts every unit to the extraction model in turn. The two are read at once: `on` takes about 1,500 s and $0.27, `off` about 1,050 s and $0.24. Keep `--homes` short: a core's socket lies inside its home, macOS allows its path 103 bytes, and `prepare` refuses a deeper folder before it spends anything.
- `answers` puts the 84 questions to each version and appends a line for each answer: 336 answers in about four minutes, for about $2.80. It stops once what it wrote costs more than `--limit-usd`.
- `grade` asks the AI grader, Claude Sonnet 5.5, for a verdict on each answer, at about $0.0004 an answer. It stops past $2 unless `--limit-usd` says otherwise.
- `analyze` writes each version's accuracy and, with `--primary-versus`, sets every version against `rag-wide` on the primary questions. It calls no model and takes seconds. `--draw 40` draws 40 answers for grading by hand, 200 unless told otherwise.
- `reading` measures what each home read against the truth the generator holds for the workspace's seed. It needs both homes, so `prepare` reads both even where every version answers on `on`.
- `hand-grade` shows the drawn answers one at a time, with the question and the gold answer and never the version: `y` correct, `n` incorrect, `s` skip, `q` save and leave. Run `analyze` again afterwards, and its table of how the AI grader agrees with you counts your grades.

To price other versions, multiply 84 questions by what one answer costs. At `--concurrency 8` one process writes about 100 answers a minute on the fast model, and the small model's versions go several times faster.

| Versions | Dollars an answer |
|---|---|
| `rag-new`, `rag-history-new`, `rag-lines`, `timeline-tracker`, `same-layout`, `timeline-built`, `timeline-full`, `full-no-spoken`, `full-no-marks`, `full-no-linking` | 0.0042 to 0.0050 |
| `product` and `agent` | 0.0054 and 0.0166 |
| `rag-wide`, `wide-full` and `read-all` | 0.0113, 0.0118 and 0.021 |
| the small model's versions, ending in `-small` | 0.0002, but 0.0006 for `rag-wide-small` and 0.0017 for `read-all-small` |

## The full run

The freeze file fixes it: every test workspace, seeds 2001 to 2020, both homes of each, the 14 versions of `testRun.versions` and the 8 of `testRun.small` on every workspace, and `agent` on 2001 to 2004 alone. Generate the test set only for this run, since prompts and settings are tuned on practice workspaces alone. The first run of each version decides. Running a command again after a failure completes that run, and a later repeat is reported beside it and decides nothing.

```
pnpm eval generate team test --chatter 2000
ws() { for s in "$@"; do printf -- '--workspace packages/evals/generated/team-test/chatter-2000/team-%s\n' "$s"; done; }
pnpm eval prepare $(ws {2001..2020}) --homes ~/kk-study/homes --linking both --concurrency 20 --limit-usd 16
```

`ws` writes `--workspace` and a folder for each seed it is given. `prepare` reads the 40 homes 20 at a time. If it stops, run it again: a home with its `prepared.json` is left as it is, and a half-prepared one is read again from scratch. The answers come from four processes, one for each group of workspaces, each with a file of its own. A home is opened by one core at a time, and an answers file names the homes it was started on, so no two processes may share a workspace or a file. The versions are read from the freeze file, so none is retyped.

```
F=packages/evals/results/timeline-comparison-freeze.json
V=$(node -p "const f = require('./$F'); [...f.testRun.versions, ...f.testRun.small].join(',')")
O=$HOME/kk-study/test && mkdir -p $O
pnpm eval answers $(ws {2001..2004}) --homes ~/kk-study/homes --versions $V,agent --out $O/group-a.jsonl --concurrency 8 --limit-usd 60 > $O/group-a.log 2>&1 &
pnpm eval answers $(ws {2005..2010}) --homes ~/kk-study/homes --versions $V --out $O/group-b.jsonl --concurrency 8 --limit-usd 60 > $O/group-b.log 2>&1 &
pnpm eval answers $(ws {2011..2015}) --homes ~/kk-study/homes --versions $V --out $O/group-c.jsonl --concurrency 8 --limit-usd 60 > $O/group-c.log 2>&1 &
pnpm eval answers $(ws {2016..2020}) --homes ~/kk-study/homes --versions $V --out $O/group-d.jsonl --concurrency 8 --limit-usd 60 > $O/group-d.log 2>&1 &
wait
```

Each log ends with how many answers are still to ask. Where any are, run that group's command again: it drops the answers that failed, asks them again and leaves the rest. `analyze` reads one answers file, so the four are then joined. Their workspaces differ, so no answer and no question's evidence is there twice.

```
cat $O/group-?.jsonl > $O/test.jsonl
cat $O/group-?.jsonl.evidence.jsonl > $O/test.jsonl.evidence.jsonl
pnpm eval grade $O/test.jsonl $(ws {2001..2020}) --limit-usd 20
pnpm eval analyze $O/test.jsonl $(ws {2001..2020}) --out $O/analysis \
  $(node -p "const f = require('./$F'); [...f.deciding.map((c) => '--deciding ' + c), ...f.harm.map((c) => '--compare ' + c)].join(' ')")
pnpm eval reading $(ws {2001..2020}) --homes ~/kk-study/homes --out $O/reading
pnpm eval hand-grade $O/test.jsonl $(ws {2001..2020}) --drawn $O/analysis/analysis-test.hand-draw.jsonl
```

`grade` takes `--limit-usd 20` here, since its own limit of $2 would stop it early. Holm's correction runs over exactly the freeze's `deciding` comparisons. Its two `harm` checks go in as `--compare`, outside the correction, and are read against the rule. `read-all` is in no deciding comparison, so a run short of money can answer it on fewer workspaces without touching what decides.

| | Answers | Time | Cost |
|---|---|---|---|
| `prepare`, 40 homes of about 1,900 units each | | about an hour | about $10 |
| the 14 versions on the fast model | 23,520 | about 1.5 hours over four processes, where rate limits allow | about $160, of it `read-all` about $35 |
| the 8 versions on the small model, and `agent` on four workspaces | 13,440 and 336 | in the time above | about $6 each |
| `grade`, then `analyze` and `reading` | 37,296 | about 50 minutes, then a minute | about $15 |
| In all | | about 3.5 hours | about $200 |

The kept run differs from this in one way, fixed before its first answer: to stay under its budget, `read-all` answered only seeds 2001 to 2010. It holds 36,456 answers, none failed, and cost $174.75: $10.25 to prepare the homes, $152.33 for the answers and $12.17 to grade them. The answers took about an hour over the four processes, and a short provider outage stopped two of them once, after which their commands were run again as above.

## What each file holds

`<name>` is the answers file's name without `.jsonl`.

| File | What it holds |
|---|---|
| `packages/evals/generated/team-<set>/chatter-2000/team-<seed>/` | A workspace: its streams as `*.jsonl`, `workspace.json`, and `questions.json` with each question's gold answer and labels. The repository keeps none. |
| `<homes>/team-<seed>/on` and `off` | The data folders of the cores that read the workspace. Beside each, `on.cassette.jsonl` or `off.cassette.jsonl` keeps every model call of the reading with its raw reply, and `on.prepared.json` or `off.prepared.json`, written last, the units, statements and topics, the seconds and dollars, the models, the commit and a hash of the workspace's files. A home without that file is half-prepared. |
| `<file>` | One answer a line: the version, the model, the answer, its citations, its times, tokens and cost. |
| `<file>.meta.json` | The models, the commit, a hash of each prompt and of each home's preparation. A run refuses a file made under others. |
| `<file>.evidence.jsonl`, `.grades.jsonl` and `.hand.jsonl` | What each question's search found, with the wider search and each pack, the AI grader's verdicts, and the grades by hand. |
| `<out>/analysis-<name>.md` and `.json` | The summary, and everything the analysis found. |
| `<out>/analysis-<name>.versions.csv`, `.accuracy.csv`, `.comparisons.csv` and `.slices.csv` | Each version's outcomes, `median_ms` and costs, its accuracy overall, by kind and on the primary questions, each comparison's `difference`, interval, `p` and `holm_p`, and the accuracy on each slice of the questions. |
| `<out>/analysis-<name>.chart.tex`, `.chart.csv`, `.disagreements.jsonl` and `.hand-draw.jsonl` | Accuracy against median time as a pgfplots picture and its points, the answers the AI grader and the rule disagree on, and the draw for `hand-grade`. |
| `<path>.json` and `<path>.md` | What `reading` measured, and its tables. |

The kept run, in `course/results/timeline-comparison/`:

| File | What it holds |
|---|---|
| `test.jsonl.gz`, `test.jsonl.grades.jsonl.gz` and `test.jsonl.evidence.jsonl.gz` | The four groups' answers joined, with the AI grader's verdicts and each question's evidence. |
| `test.jsonl.hand.jsonl` | The 200 grades by hand of the answers `analyze` drew, given blind to the version. Put it beside the decompressed answers for `analyze` to count it. |
| `analysis-test.*` | What `analyze` wrote, with the freeze's deciding comparisons and harm checks and the exploratory comparisons of the report. |
| `reading-test.json` and `.md` | What `reading` measured on the 40 test homes. |
| `causes-test.json` | For five versions, why each wrong answer to a primary question was wrong: the newest statement not shown, an old value given, or another error. |
| `recompute.py` and `recompute-output.txt` | A script that uses only Python's standard library and none of this repository's code, and what it printed: every deciding comparison and harm check recomputed from the raw files, and the rule read twice. Its median times leave out the time of the search, which the analysis counts. Run it as `python3 -I recompute.py <answers> <the chatter-2000 folder of team-test> <freeze file> <analysis-test.json> <out dir>`. |
| `stale-container.md` | An exploratory look, made after the run, at why `timeline-full` failed the stale-container questions of seeds 2001 to 2010, with cases. |

## Checking a result against the freeze

- **The code.** `git status` shows no change, and `commit` in each answers file's `.meta.json` and in each `prepared.json` is the commit you checked out. `shasum -a 256 packages/evals/src/scoring/grade.ts` prints the freeze's `instructions.graderFile`.
- **The prompts and models.** In each answers file's `.meta.json`, `promptHash` is `instructions.answerFirstVersions`, `everyKindPromptHash` is `instructions.answerLaterVersions`, and `models` holds the models and efforts of `models.answerModels`: `gpt-6.2-sol` at `low` for the fast versions and `gpt-6-luna` at `none` for the small ones.
- **The comparisons.** In `analysis-test.comparisons.csv` the rows whose `deciding` is `true` are exactly the freeze's `deciding`, and each has a `holm_p`.
- **The rule.** The freeze's `rule` has two readings. (A) holds when the row `timeline-full,rag-wide@primary` has a `difference` of 0.05 or more and a `holm_p` below 0.05, the row `timeline-full,rag-wide@kind!=changed@kind!=history` has a `difference` of -0.01 or more, and the `median_ms` of `timeline-full` in `analysis-test.versions.csv` is at most 300 above that of `rag-wide`. (B) is the same three checks for `wide-full` against `rag-wide`.
- **The practice numbers.** `practicePilot.accuracyByGrader` gives each version's accuracy on the 288 primary questions of the eight practice workspaces. A run of all eight at the frozen commit should land near them but not on them, since models write the answers and the grades. One workspace's 36 questions say little.

## The follow-up: the decision index

Most of `rag-wide`'s wrong answers to the primary questions, 182 of 202, never saw the newest statement. The follow-up tests an index made at ingest that finds and never decides. A small model reads each chunk of chat, meetings and documents once and lists what the chunk settles: for each statement one plain sentence and the question it answers. The sentences are embedded beside the chunk. A question is ranked by meaning alone, a chunk scoring as the best of its own vector and its sentences' vectors, and the chunks that settle something come before all others. The answer model is never shown the sentences: it reads the chunks themselves, with their dates. `decision-index` fills 12,000 characters of excerpts from that ranking, and `rag-deep` fills the same room from the product's own search, so the two differ in the ranking alone. `course/results/decision-index/freeze.json` fixed the method, the comparisons and a rule of four conditions before the index read any test workspace.

The run met three of the four, so the rule as fixed is not met.

| Condition | Result | Met |
|---|---|---|
| At least 80% of the 720 primary questions, with 85% as the higher bar | 92.2% (664), the low end of its 95% interval at 90.0% | yes, both bars with room |
| `rag-wide` beaten by 5 points or more | 92.2% against 71.9%: 20.3 points ahead, 162 questions won and 16 lost, Holm p 2.8e-31 | yes |
| `rag-deep` beaten by 5 points or more on the 360 primary questions of seeds 2001 to 2010 | 92.5% against 81.4%: 11.1 points ahead, 49 won and 9 lost, Holm p 9.0e-8 | yes |
| No harm: at least as many right as `rag-wide` of the 84 questions of seeds 2001 to 2004 that are neither changed nor history | 80 against 82 | no |

- **The harm check.** The two versions differ on four of the 84 answers, and `read-by-hand.md` reads each. `decision-index` won one. One loss is a real error: the reading listed a proposal the meeting rejected as settled, and the answer model took its value. Two losses give the gold value and add a true exception for a narrower case, which the AI grader rejects. By the rule scorer the two versions answer 82 each. At 84 questions the check settles nothing either way (p 0.63), and no claim of no harm is made. One part could be counted with no new answer: on all 20 workspaces the chunk that states the gold value fits the budget for each of the 300 questions about an unchanged fact (`ablation.json`), so the index hid no such fact here.
- **Where the gain comes from.** `decision-index` was shown the chunk that states the gold answer for 96.4% of the primary questions, and `rag-deep` for 84.7% of its 360. `ablation.json`, made after the test, fills the same room from four rankings: the chunks' own vectors reach 80.3%, with the settled chunks first 95.4%, with the sentences' vectors and no such order 90.8%, and with both 96.4%.
- **What is left.** Of `decision-index`'s 56 wrong answers to the primary questions, 25 never saw the gold chunk, 19 saw it and gave another value, 18 of them a replaced one, and 12 hold the gold value by the rule scorer. `read-all` still leads where a workspace fits one prompt: 359 of the 360 against 333.
- **Cost.** The reading cost $0.13 for a workspace of about 2,000 chunks and took 70 s over 24 calls at once. An answer costs about a cent, as `rag-wide`'s does. The picks are ranked before the run, so an answer's time leaves out the question's embedding and the ranking, which took under a millisecond.
- **Limits.** This is the second use of the test workspaces. The index's instructions were written knowing the kinds of statement and of look-alike the generator makes, though their wording and every constant were fixed on practice workspaces alone. The benchmark has no answer in a chunk that settles nothing, so putting the settled chunks first costs nothing here that it might cost elsewhere. `rag-deep` answered half the workspaces and the harm check ran on four, to stay under the budget. The ranking is made by a script outside the core. No new answer was graded by hand.

### Running it

The index reads the `on` homes `prepare` made, so run the full run's `generate` and `prepare` first. The commands below use its `ws`. `decision_index.py` needs Python 3 with numpy and `OPENAI_API_KEY`. It keeps every reply and vector in `--cache`, so a second run asks nothing again. The kept run cost $17.41 on the test workspaces: $2.67 for the index, $13.30 for 1,272 answers and $1.44 to grade them.

```
P=$HOME/kk-study/follow-up && mkdir -p $P
python3 course/results/decision-index/decision_index.py $(ws {2001..2020}) --homes ~/kk-study/homes --cache $P/cache \
  --out $P/picks.jsonl --summary $P/picks.summary.json --limit-usd 3
pnpm eval answers $(ws {2001..2004}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index,rag-deep --primary --out $P/group-a.jsonl --concurrency 8 --limit-usd 8
pnpm eval answers $(ws {2001..2004}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index --out $P/group-a.jsonl --concurrency 8 --limit-usd 8
pnpm eval answers $(ws {2005..2010}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index,rag-deep --primary --out $P/group-b.jsonl --concurrency 8 --limit-usd 8
pnpm eval answers $(ws {2011..2020}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index --primary --out $P/group-c.jsonl --concurrency 8 --limit-usd 8
pnpm eval grade $P/group-a.jsonl $(ws {2001..2004})
pnpm eval grade $P/group-b.jsonl $(ws {2005..2010})
pnpm eval grade $P/group-c.jsonl $(ws {2011..2020})
```

The second command on `group-a.jsonl` asks `decision-index` the questions that are not primary, for the harm check and the other kinds of question. The analysis reads the new answers joined onto the first study's, with the first study's evidence file, so that its label of whether a question's top hits held the newest statement is the one both use. The kept files make it again with no model and no key:

```
R=course/results
gunzip -c $R/timeline-comparison/test.jsonl.gz $R/decision-index/answers.jsonl.gz > $P/test.jsonl
gunzip -c $R/timeline-comparison/test.jsonl.grades.jsonl.gz $R/decision-index/answers.jsonl.grades.jsonl.gz > $P/test.jsonl.grades.jsonl
gunzip -c $R/timeline-comparison/test.jsonl.evidence.jsonl.gz > $P/test.jsonl.evidence.jsonl
cp $R/timeline-comparison/test.jsonl.hand.jsonl $P/
F=$R/decision-index/freeze.json
pnpm eval analyze $P/test.jsonl $(ws {2001..2020}) --out $P/analysis \
  $(node -p "const f = require('./$F'); [...f.deciding.map((c) => '--deciding ' + c), ...[...f.harm, ...f.reported].map((c) => '--compare ' + c)].join(' ')")
```

The kept run, in `course/results/decision-index/`:

| File | What it holds |
|---|---|
| `freeze.json` and `working-tree.patch` | What was fixed before the test. Nothing was committed before the run, so the freeze pins each file of the change by its hash, and the patch is the whole change on the commit `base.commit` names. |
| `decision_index.py` | The index: the reading, the vectors and the ranking, written as a picks file for `answers --picks`. |
| `picks.jsonl.gz` and `picks.summary.json` | The chunks named for each of the 1,680 questions, best first, and what each workspace's index came to. |
| `replies/` | Every reply of the small model with a hash of its request, its model and its cost, one file a workspace. Decompressed into the `--cache` folder, they let `decision_index.py` run again without the small model. The vectors are not kept: they are embedded again for about $0.06, and a ranking may then differ where two scores are all but equal. |
| `answers.jsonl.gz`, `answers.jsonl.grades.jsonl.gz` and `answers.jsonl.evidence.jsonl.gz` | The three groups' answers joined, the AI grader's verdicts, and the chunks each question was shown. |
| `analysis-test.*` | What `analyze` wrote for the first study's answers and these together. |
| `test_report.py` and `report.json` | Fixed with the freeze: the interval over workspaces that the first condition's room is read from, how often the gold chunk was shown, the other kinds of question and the index's cost. |
| `recompute.py` and `recompute-output.txt` | A script that uses only Python's standard library and none of this repository's code, and what it printed: the four conditions recomputed from the raw files, all 39 numbers the same as the analysis. Its paths were made arguments after the run, and the output kept is its run on these files. Run it as `python3 -I recompute.py <the first study's answers> <the chatter-2000 folder of team-test> <freeze file> <analysis-test.json> <the follow-up's answers>`. |
| `ablation.py`, `ablation.json`, `posthoc.py`, `posthoc.json` and `read-by-hand.md` | Made after the test, deciding nothing: the four rankings at the same budget and how often the gold chunk of every other kind of question fits it, the causes of wrong answers, the rule scorer beside the AI grader, and the answers read by hand. |
| `spend.json` | What the follow-up cost with its practice runs: $21.76. |

`test_report.py`, `posthoc.py` and `ablation.py` read the chunks from the prepared `on` homes, and each file's head gives its usage. The freeze's `testRun.tools` also names four shell scripts that held the run's local paths: they are not kept, and the commands above are theirs. To check the code against the freeze, run this at the commit that added the freeze file, where the folder was still `packages/evals/results/decision-index/`. It prints `OK` for each file the freeze pins.

```
git switch --detach $(git log --diff-filter=A --format=%H -1 -- packages/evals/results/decision-index/freeze.json)
node -e "const f = require('./packages/evals/results/decision-index/freeze.json'); for (const [p, h] of Object.entries(f.base.files)) console.log(h + '  ' + p)" | shasum -a 256 -c
```

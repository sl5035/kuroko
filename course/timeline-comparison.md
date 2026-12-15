# Comparing plain RAG, the fact timeline and the decision index

Kuroko's study asks how an LLM's context should be built so that answers stay current when a team's decisions change. Each version of the answerer is shown its own evidence for the same questions on the same made-up team workspaces: the hits of a search, a wider search, the whole workspace, the hits with the fact timeline's records and marks, or the chunks the decision index ranks first. An AI grader marks each answer against the gold answer the generator holds. This page covers three runs, each fixed in a freeze file before its test workspaces existed. The fresh comparison, first below, is the report's main result: every method on 20 new workspaces. The first test compared the timeline with search, and the follow-up at its end first scored the decision index on the first test's workspaces. For each run the page gives the result, the commands, and the time and money they take. It ends with how to build the report and what to do when a step fails. [command-line.md](../docs/command-line.md) gives every option of the commands as they are now.

The report, the course's README and the notebooks call three systems by shorter names than the runs' files and this page do. The report's `rag` is `rag-new` here, `timeline` is `timeline-full` and `timeline-wide` is `wide-full`. `rag-lines`, `rag-wide`, `decision-index` and `read-all` have the same name everywhere.

## Before you start

- Node 24 and pnpm 11, as the [README](../README.md) says. Run every command from the root of a checkout once `pnpm install` has run.
- A git clone, not a download of the files, since the runs reach the commits they ran at with `git worktree` and `git switch`.
- Python 3. The scripts that recompute the results and write the report's tables use only its standard library. `decision_index.py` also needs numpy.
- For the notebooks, the packages in [notebooks/requirements.txt](notebooks/requirements.txt). GitHub shows them with their outputs, so Jupyter is needed only to run them again.
- Tectonic, to build the report.

`prepare`, `answers` and `decision_index.py` call OpenAI with the key in `OPENAI_API_KEY`. `prepare` and `answers` hand it to the cores they start over each core's socket, so no home ever holds it. `grade` calls Anthropic with the key in `ANTHROPIC_API_KEY`. `generate`, `analyze`, `reading`, `hand-grade` and the Python scripts other than `decision_index.py` call no model and read no key. So every step that costs money needs both keys:

| Step | Keys | Cost |
|---|---|---|
| Checking the kept results, and building the report | none | nothing |
| A small run | both | about $3.50 |
| The fresh comparison | both | $132.51 as kept |
| The first test's full run | both | about $200, and $174.75 as kept |
| The follow-up | both | $17.41 as kept |

A key is never typed into a command. Run these, paste each key and press Return: the key is neither shown nor kept in the shell's history.

```
read -rs OPENAI_API_KEY && export OPENAI_API_KEY
read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
```

## The fresh comparison

The report rests on this run. The two tests below it each answered a narrower question, and the decision index was scored on the same workspaces whose errors had suggested it. Here every method meets every other on 20 workspaces that did not exist when the rule was written: plain RAG (`rag-new`), RAG with line-level dates (`rag-lines`), the wider search (`rag-wide`), the fact timeline over plain and over wide search (`timeline-full` and `wide-full`), the decision index (`decision-index`) and the whole workspace in the prompt (`read-all`), each on all 84 questions of each workspace. `course/results/fresh-comparison/freeze.json` fixed the code, the seeds, six deciding comparisons, four checks of no harm and two verdicts before the generator wrote the first workspace, and its hash is in `freeze.sha256`.

The first verdict held and the second did not. On the 720 primary questions `decision-index` answered 91.0%, against 72.4% for `rag-wide` (148 questions won, 14 lost), 54.2% for `timeline-full` and 53.8% for `rag-new`, and it passed both of its checks of no harm. `timeline-full` tied `rag-new` (52 won, 49 lost) and failed its check on facts that never changed, with 5 losses and no wins. `read-all` answered 97.6%. All six deciding comparisons came out as the freeze predicted. `recompute.py`, which uses only Python's standard library, read the raw files again and matched every accuracy, win, loss, p-value and median.

### Running it

The systems run at the commit the freeze names, `e8d11d8c`, which holds every version of the earlier tests and the decision index. That commit's generator writes only the seeds 2001 to 2020, so the workspaces come from a later commit, whose generator writes those seeds byte for byte and takes `--seeds`. The analysis scripts in `course/report` come from a third checkout, the one this page is in. Make the two older checkouts beside it, and install each:

```
git worktree add ../kk-harness e8d11d8c && (cd ../kk-harness && pnpm install)
git worktree add ../kk-generator 3084d043 && (cd ../kk-generator && pnpm install)
(cd ../kk-generator && pnpm eval generate team test --chatter 2000 --seeds 4001-4020)
```

Check the workspaces against the kept hashes, which name each file under `ws/`:

```
mkdir -p ~/kk-fresh && ln -sfn $(cd ../kk-generator && pwd)/packages/evals/generated/team-test/chatter-2000 ~/kk-fresh/ws
(cd ~/kk-fresh && shasum -a 256 -c $OLDPWD/course/results/fresh-comparison/ws.sha256 | grep -vc ': OK$')
```

It prints 0 when all 160 files match. The rest runs in `../kk-harness`, with the keys read as in "Before you start" above. `ws` writes `--workspace` and a folder for each seed:

```
cd ../kk-harness
F=~/kk-fresh
ws() { for s in "$@"; do printf -- '--workspace\n%s/ws/team-%s\n' "$F" "$s"; done; }
pnpm eval prepare $(ws {4001..4020}) --homes $F/homes --linking on --concurrency 20 --limit-usd 7
python3 packages/evals/results/decision-index/decision_index.py $(ws {4001..4020}) --homes $F/homes --cache $F/cache \
  --out $F/picks.jsonl --summary $F/picks.summary.json --limit-usd 3.5
```

Each group of five workspaces answers in two passes into one file: the six versions other than `read-all` first, then `read-all`. The four groups' first passes can run at once. A `read-all` request holds the whole workspace, about 150,000 tokens, so its pass runs one group at a time with 4 requests in flight. The second pass names `decision-index` again only so that the file's record of the picks matches, and the answers already in the file are not asked again.

In `../kk-harness`, at `e8d11d8c`:

```
six() {
  pnpm eval answers $(ws "${@:2}") --homes $F/homes --picks $F/picks.jsonl --out $F/answers/group-$1.jsonl --concurrency 8 \
    --versions rag-new,rag-lines,rag-wide,timeline-full,wide-full,decision-index --limit-usd 22 > $F/logs/group-$1.log 2>&1
}
everything() {
  pnpm eval answers $(ws "${@:2}") --homes $F/homes --picks $F/picks.jsonl --out $F/answers/group-$1.jsonl --concurrency 4 \
    --versions decision-index,read-all --limit-usd 10.5 >> $F/logs/group-$1.log 2>&1
}
mkdir -p $F/answers $F/logs
six a {4001..4005} & six b {4006..4010} & six c {4011..4015} & six d {4016..4020} & wait
everything a {4001..4005}; everything b {4006..4010}; everything c {4011..4015}; everything d {4016..4020}
pnpm eval grade $F/answers/group-a.jsonl $(ws {4001..4005}) --limit-usd 2
pnpm eval grade $F/answers/group-b.jsonl $(ws {4006..4010}) --limit-usd 2
pnpm eval grade $F/answers/group-c.jsonl $(ws {4011..4015}) --limit-usd 2
pnpm eval grade $F/answers/group-d.jsonl $(ws {4016..4020}) --limit-usd 2
```

The kept run first sent the `read-all` passes of all four groups at once with 8 requests in flight each, and 1,123 of those 1,680 answers failed with errors from the provider. The passes above, run again in this way, asked only those and finished with none.

The four groups are then joined and analyzed with the freeze's comparisons, none retyped. The `read-all` pass searched again and wrote a second evidence line for each question. The versions that answer from search saw the first pass's search, whose line holds `wide`, so only those lines are joined. On the kept run this changes nothing in the analysis, but `causes.py` needs the first pass's lines.

In `../kk-harness`, at `e8d11d8c`:

```
mkdir -p $F/all
for x in "" .grades.jsonl; do cat $F/answers/group-{a,b,c,d}.jsonl$x > $F/all/fresh.jsonl$x; done
cat $F/answers/group-{a,b,c,d}.jsonl.evidence.jsonl \
  | python3 -c 'import sys, json; sys.stdout.writelines(l for l in sys.stdin if "wide" in json.loads(l))' > $F/all/fresh.jsonl.evidence.jsonl
Z=$OLDPWD/course/results/fresh-comparison/freeze.json
pnpm eval analyze $F/all/fresh.jsonl $(ws {4001..4020}) --out $F/all/analysis \
  $(node -p "const f = require('$Z'); [...f.deciding.map((c) => '--deciding ' + c), ...[...f.noHarm, ...f.reported].map((c) => '--compare ' + c)].join(' ')")
```

The reading measure at this commit knows only the first test's seeds. The freeze's one-line patch lets it take a test seed outside them. It also wants an `off` home beside each `on` home, and this run prepared none, so it is pointed at a folder whose `off` entries link to the `on` home, and only its `on` numbers count.

In `../kk-harness`, at `e8d11d8c`:

```
for s in {4001..4020}; do mkdir -p $F/reading/team-$s; for l in on off; do
  ln -sfn $F/homes/team-$s/on $F/reading/team-$s/$l; ln -sf $F/homes/team-$s/on.prepared.json $F/reading/team-$s/$l.prepared.json; done; done
git apply $OLDPWD/course/results/fresh-comparison/reading-seeds.patch
pnpm eval reading $(ws {4001..4020}) --homes $F/reading --out $F/all/reading-fresh
git apply -R $OLDPWD/course/results/fresh-comparison/reading-seeds.patch
```

Back in this checkout, `causes.py` sorts the wrong answers, `summarize.py` adds up the spend, and `recompute.py` checks the verdicts with no code of this repository:

```
cd -
python3 course/report/causes.py $F/all/fresh.jsonl $(ws {4001..4020}) \
  --versions rag-new,rag-lines,rag-wide,read-all,timeline-full,wide-full,decision-index --out $F/all/causes-fresh
python3 course/results/fresh-comparison/summarize.py $F --out $F/all
python3 -I course/results/fresh-comparison/recompute.py $F/all/fresh.jsonl $F/ws course/results/fresh-comparison/freeze.json
```

| | Answers | Time | Cost |
|---|---|---|---|
| `prepare`, 20 `on` homes | | about 27 minutes | about $5.40 |
| the index's notes | | about 28 minutes, a workspace at a time | about $2.70 |
| six versions, then `read-all` | 11,760 | about 15 minutes, with the failed `read-all` answers asked again | about $118.50, about $40 of it `read-all` |
| `grade`, then `analyze`, `reading` and the scripts | 11,760 | about 5 minutes | about $6 |
| In all | | about 75 minutes | $132.51, under a cap of $150 |

The kept run, in `course/results/fresh-comparison/`:

| File | What it holds |
|---|---|
| `freeze.json`, `freeze.sha256` and `reading-seeds.patch` | What was fixed before the first workspace existed, the hashes of the freeze and the patch, and the patch to the reading measure. |
| `ws.sha256` | The hash of every file of the 20 workspaces, which the generator writes again from their seeds. |
| `picks.jsonl.gz`, `picks.summary.json` and `replies/` | The chunks the index names for each of the 1,680 questions, best first, what each workspace's index came to, and every reply of the note model. Decompressed into `--cache`, the replies let `decision_index.py` run again without the model. |
| `fresh.jsonl.gz`, `fresh.jsonl.grades.jsonl.gz`, `fresh.jsonl.evidence.jsonl.gz` and `group-*.jsonl.meta.json` | The four groups' answers joined, the judge's verdicts, what each question's first search found and each pack, and each group's record of its models, prompts, homes and picks. Decompress them with `gunzip -k` before a command reads them. |
| `analysis-fresh.*` | What `analyze` wrote, with the freeze's deciding comparisons, checks of no harm and reported comparisons. |
| `reading-fresh.json` and `.md` | What the reading measure found on the 20 `on` homes. |
| `causes-fresh.json` and `.tex` | Why each wrong answer to a primary question was wrong, and for every version how often the newest statement was shown. |
| `recompute.py` and `recompute-output.txt` | A script that uses only Python's standard library and none of this repository's code, and what it printed: the accuracies, the deciding comparisons, the checks of no harm and the medians, from the raw files. |
| `prepared.json`, `spend.json` and `summarize.py` | What each home's preparation cost, with its embeddings apart, what each step cost, and the script that adds them up from the run's own files. |
| `examples.json` | What the report's last appendix quotes: five questions with the source lines that stated their values, the note model's reply to one chunk with the chunk it read, and the three prompts word for word. `course/report/examples.py gather` wrote it after the run, and `examples.py write` turns it into the appendix. |

## The first test

The run on the 20 test workspaces met neither reading of the freeze's rule. On the 720 primary questions, `timeline-full` answered 53.9% and lost to `rag-wide` (71.9%) by 18.1 points, 29 questions won against 159 lost. `wide-full`, the timeline's records over `rag-wide`'s own search, answered 69.9%, 2.1 points behind (Holm p 0.096). The one deciding comparison the timeline won is `wide-full` against `rag-wide` where the newest statement was not among the 8 hits every version shares: 5.9 points ahead (Holm p 0.003). `read-all`, the whole workspace in the prompt, answered 99.7% on the ten workspaces it ran on, at a median of 1.19 s.

- **The wrong clock is real.** Chunks dated by their document's last save answered 1% of the questions whose document was saved again after the change, against 39% where it was not. Line days, worked out by code from a document's stored versions with no model, held `rag-lines` at 36%. `timeline-full`, shown the hits without line days, answered 16%.
- **The reading at ingest missed most statements.** It kept 0.46 of the statements of a decision's value, 0.27 of those in documents. Linking precision was 0.86 and recall 0.84. Where the reading missed a change, the record said the old value was the latest read, and the answer model followed the record over the excerpts beside it.
- **The route with no model** answered 30 of the 140 plain questions about one issue, all correctly, at a median of 2 ms.

An independent script, `recompute.py` in the results, recomputed every deciding comparison and both harm checks from the raw files and matched them all. The AI grader agreed with 200 blind grades by hand on 199 (Cohen's kappa 0.99). The one it called incorrect gave the gold value and added an exception the gold answer does not hold.

The results are in `course/results/timeline-comparison/`: the answers, grades and evidence compressed with gzip, the analysis, the reading's measurement against the generator's truth, the causes of wrong answers on the primary questions, the independent recomputation, and an exploratory look at the stale-container questions. Decompress the three answer files with `gunzip -k` before `analyze` or `hand-grade` reads them.

The small run and the full run below use the commit that added the freeze file, `9a086459`. It changes nothing but that file from the commit the file names in `commit`. That commit is older than the `course` folder, so there the freeze file is still `packages/evals/results/timeline-comparison-freeze.json`, as the full run's commands below have it. Switch a checkout to it from the root:

```
git switch --detach $(git log --full-history --diff-filter=A --format=%H -1 -- packages/evals/results/timeline-comparison-freeze.json)
```

## A small run

One practice workspace and four versions, in about half an hour and for about $3.50. It shows that every command works and gives a first look. It decides nothing: the workspace has 36 primary questions, and the analysis draws its intervals over whole workspaces.

From the root of a checkout at `9a086459`:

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

From the root of a checkout at `9a086459`:

```
pnpm eval generate team test --chatter 2000
ws() { for s in "$@"; do printf -- '--workspace packages/evals/generated/team-test/chatter-2000/team-%s\n' "$s"; done; }
pnpm eval prepare $(ws {2001..2020}) --homes ~/kk-study/homes --linking both --concurrency 20 --limit-usd 16
```

`ws` writes `--workspace` and a folder for each seed it is given. `prepare` reads the 40 homes 20 at a time. If it stops, run it again: a home with its `prepared.json` is left as it is, and a half-prepared one is read again from scratch. The answers come from four processes, one for each group of workspaces, each with a file of its own. A home is opened by one core at a time, and an answers file names the homes it was started on, so no two processes may share a workspace or a file. The versions are read from the freeze file, so none is retyped.

From the root of a checkout at `9a086459`:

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

From the root of a checkout at `9a086459`:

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

From the root of a checkout at `ef46917e`, the commit that added the follow-up's freeze file, where the script is still in `packages/evals/results/decision-index/`:

```
P=$HOME/kk-study/follow-up && mkdir -p $P
python3 packages/evals/results/decision-index/decision_index.py $(ws {2001..2020}) --homes ~/kk-study/homes --cache $P/cache \
  --out $P/picks.jsonl --summary $P/picks.summary.json --limit-usd 3
pnpm eval answers $(ws {2001..2004}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index,rag-deep --primary --out $P/group-a.jsonl --concurrency 8 --limit-usd 8
pnpm eval answers $(ws {2001..2004}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index --out $P/group-a.jsonl --concurrency 8 --limit-usd 8
pnpm eval answers $(ws {2005..2010}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index,rag-deep --primary --out $P/group-b.jsonl --concurrency 8 --limit-usd 8
pnpm eval answers $(ws {2011..2020}) --homes ~/kk-study/homes --picks $P/picks.jsonl --versions decision-index --primary --out $P/group-c.jsonl --concurrency 8 --limit-usd 8
pnpm eval grade $P/group-a.jsonl $(ws {2001..2004})
pnpm eval grade $P/group-b.jsonl $(ws {2005..2010})
pnpm eval grade $P/group-c.jsonl $(ws {2011..2020})
```

The second command on `group-a.jsonl` asks `decision-index` the questions that are not primary, for the harm check and the other kinds of question. The analysis reads the new answers joined onto the first study's, with the first study's evidence file, so that its label of whether a question's top hits held the newest statement is the one both use. The kept files make it again with no model and no key. It needs only `../kk-harness`, made as the fresh comparison's "Running it" shows, and the loop prints nothing when the seven `analysis-test.*` files kept are the ones `analyze` writes.

From the root of this checkout, with `analyze` in `../kk-harness` at `e8d11d8c`:

```
P=$HOME/kk-study/follow-up && mkdir -p $P
R=course/results
gunzip -c $R/timeline-comparison/test.jsonl.gz $R/decision-index/answers.jsonl.gz > $P/test.jsonl
gunzip -c $R/timeline-comparison/test.jsonl.grades.jsonl.gz $R/decision-index/answers.jsonl.grades.jsonl.gz > $P/test.jsonl.grades.jsonl
gunzip -c $R/timeline-comparison/test.jsonl.evidence.jsonl.gz > $P/test.jsonl.evidence.jsonl
cp $R/timeline-comparison/test.jsonl.hand.jsonl $P/
F=$PWD/$R/decision-index/freeze.json
ws() { for s in "$@"; do printf -- '--workspace packages/evals/generated/team-test/chatter-2000/team-%s\n' "$s"; done; }
(cd ../kk-harness && pnpm eval generate team test --chatter 2000 && pnpm eval analyze $P/test.jsonl $(ws {2001..2020}) --out $P/analysis \
  $(node -p "const f = require('$F'); [...f.deciding.map((c) => '--deciding ' + c), ...[...f.harm, ...f.reported].map((c) => '--compare ' + c)].join(' ')"))
for f in $R/decision-index/analysis-test.*; do cmp $f $P/analysis/${f##*/}; done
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
git switch --detach $(git log --full-history --diff-filter=A --format=%H -1 -- packages/evals/results/decision-index/freeze.json)
node -e "const f = require('./packages/evals/results/decision-index/freeze.json'); for (const [p, h] of Object.entries(f.base.files)) console.log(h + '  ' + p)" | shasum -a 256 -c
```

## Building the report

The report's tables and numbers come only from the scripts beside it, which read the kept runs and call no model. `fresh.py` writes the fresh comparison's, and `tables.py`, `followup.py` and `final.py` the earlier tests', whose arguments are in each script's head. The PDF builds with Tectonic, which fetches the LaTeX packages it needs on its first run:

```
python3 course/report/fresh.py --result course/results/fresh-comparison --out course/report/tables
cd course/report && tectonic report.tex
```

Never write `numbers.tex` or `followup-numbers.tex` again. `tables.py` and `followup.py` take the first study's spend from `spend()` in `tables.py`, which adds up what every answers file, prepared home and grading log under `--spend-root` cost. The folder of runs they were written from now also holds later runs, so the totals would come out too high, and `course/results` keeps neither the first test's prepared homes nor its grading logs.

To check that the kept runs still rebuild every table and number the report reads, run the test beside the scripts from the root of the checkout. It runs the four scripts into a temporary folder and compares each file they write with the committed one, byte for byte. It leaves out the macros of `numbers.tex` and `followup-numbers.tex` whose inputs are not kept, such as the first study's spend, and its head names them. It needs only Python 3 and prints `OK` after 9 tests:

```
python3 -m unittest discover -s course/report -p "test_*.py"
```

## Troubleshooting

- **`analyze` or `answers` prints only its usage and exits with 2.** The checkout is at a commit that does not know a version, a flag or a command the line names, such as `timeline-full` or `wide-full`, `prepare`'s `--linking` or the `reading` command on the current branch. There the follow-up's `analyze` prints `usage: pnpm eval <command>` and the list of commands, ends with `[ELIFECYCLE] Command failed with exit code 2.`, and writes nothing. Run the block in the folder and at the commit the line above it names.
- **`prepare` refuses a home before it spends anything.** A core's socket lies inside its home, and macOS allows its path 103 bytes. Choose a shorter `--homes`.
- **A command stopped part of the way.** `prepare`, `answers` and `grade` stop at their `--limit-usd`, and a provider's outage can stop them too. Run the same command again: `answers` asks only what its file lacks, `grade` grades only what has no verdict, and `prepare` prepares again from scratch only a home without its `prepared.json`.
- **`answers` says the file holds answers made with another prompt, other models or another search.** Every run into one file must have the same commit's prompts, the same homes and the same picks. Pass `--picks` on every pass into a file that holds `decision-index`, and name a new file for anything else.
- **`decision_index.py` fails on import.** It needs Python 3 with numpy, and `OPENAI_API_KEY` in the environment.
- **`reading` says a workspace is no team workspace of a seed of a set.** The patch is not on. It is meant to be on only for that one command.
- **`analyze` or `causes.py` says an answer has no grade.** Run `grade` again on that group's file, and join the groups again.
- **Many `read-all` answers fail with an error from the provider.** Each request holds a whole workspace. Run that pass again, one group at a time with `--concurrency 4`. It asks only the answers that failed.
- **`grade` and `answers` on the same file at once.** `answers` writes its file again to drop the lines that failed, so a `grade` running beside it can lose its place. Grade a file only once its answers are done.
- **The numbers differ a little from the kept ones.** Models write the answers and the grades, so a run again lands near the kept numbers but not on them. The kept files reproduce every table exactly with no model and no key.

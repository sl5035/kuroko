# The app's final test

This is the last test of the course project. It compares the app as it was with the app rebuilt around the decision index, on 20 workspaces no run had seen.

## What was compared

- **The old app** is `dev` at 7e7dc3c7. It answers from the 12 best hits of a hybrid search, with a fact timeline that a model read from what people write and say, and the records of decisions built from it.
- **The new app** is the top of four pull requests at 911ae90c. Its answer path is the same as at bf295ed3, the commit the test ran on, and the commit after it changes only two sentences of documentation. It differs from the old app in four ways:
  - It answers from up to 100 hits filled to 12,000 characters, each line with the day it was first written.
  - A small model reads each chunk once as it arrives and notes what it settles.
  - Search ranks chunks by those notes.
  - The text-read timeline is gone. The timeline holds only what a tracker's own record says.

## The rule

The rule was written into `freeze.json` and hashed before any of the 20 workspaces existed. The new app had to meet all four conditions:

1. **Bar.** At least 85% of the primary questions right, with the low end of the 95% interval at 80% or more. The interval is the lower of a Wilson interval and a bootstrap over workspaces.
2. **Lead.** At least 20 points ahead of the old app on the primary questions, with an exact McNemar test at p below 0.05.
3. **No harm.** On the questions where the fact neither changed nor has a history, the low end of the paired difference's 95% interval at -2 points or more.
4. **Time.** A median answer at most 300 ms slower than the old app's, and a 95th percentile under 8,000 ms.

## The result

**All four conditions are met.**

| | New app | Old app |
|---|---|---|
| Primary questions right | 654 of 720 (90.8%) | 253 of 720 (35.1%) |
| Every question right | 1,519 of 1,680 (90.4%) | 915 of 1,680 (54.5%) |
| Facts that changed | 733 of 800 (91.6%) | 333 of 800 (41.6%) |
| History | 383 of 460 (83.3%) | 207 of 460 (45.0%) |
| Facts that did not change | 283 of 300 (94.3%) | 255 of 300 (85.0%) |
| Questions the sources cannot answer | 120 of 120 (100%) | 120 of 120 (100%) |
| Median answer time | 1,765 ms | 1,657 ms |
| 95th percentile answer time | 2,448 ms | 2,759 ms |
| Cost of an answer | $0.0111 | $0.0054 |
| Preparing a workspace | $0.139, about 2 minutes | $0.267, about 25 minutes |

How each condition came out:

1. **Bar:** 90.8%, with the low end of the interval at 88.2%.
2. **Lead:** 55.7 points. The new app was right on 409 questions the old app got wrong, and wrong on 8 the old app got right. The p value is 1.3e-109.
3. **No harm:** the new app got 403 of the 420 questions right and the old app 375. The low end of the interval is +3.36 points.
4. **Time:** the median is 108 ms slower, and the 95th percentile is 2,448 ms.

## How it ran

- The 20 workspaces are seeds 3001 to 3020, drawn from the test half of the generator. Their file hashes are in `ws.sha256`. At the new commit the generator writes the practice seeds and two test seeds exactly as at the old commit.
- Each app prepared its own homes and answered all 84 questions of each workspace through its own product path. Both ran at the same time, in the same layout.
- The old app had 2 provider errors. They were asked again once, as the freeze allows. Neither app has a missing, failed or ungraded answer.
- Claude Sonnet 5.5 graded every answer, through scoring code that is the same at both commits.
- The evaluation's own analysis, in `analysis-new.*` and `analysis-old.*`, gives the same counts as `final_test.py`.
- Before the freeze, the whole new app was measured on the 8 practice workspaces against the old app. It met the same rule there with 263 of 288 (91.3%). That run is in `practice/`, beside every earlier practice run of the build, each read against the old app by `final_test.py`.

## Checking it without keys

These commands rebuild `final-test.txt`, and with it the 90.8% against 35.1%, from the kept answers and grades. None calls a model. Run them from the root of a checkout of the current branch once `pnpm install` has run, with Python 3:

```
R=course/results/app-final-test
K=$HOME/kk-final && mkdir -p $K
for x in new old; do for y in "" .grades.jsonl; do gunzip -c $R/$x.jsonl$y.gz > $K/$x.jsonl$y; done; done
pnpm eval generate team test --seeds 3001-3020
python3 -I $R/final_test.py --old $K/old.jsonl --new $K/new.jsonl --workspaces packages/evals/generated/team-test/chatter-2000 \
  --seeds 3001-3020 --out $K/result
cmp $K/result/final-test.txt $R/final-test.txt
```

`final_test.py` prints the result, and `cmp` prints nothing when it is the kept one. The `final-test.json` it writes differs from the kept one only in what preparing the homes cost, since the homes are not kept.

`ws.sha256` is not in the format `shasum -c` reads. Each of its lines is a workspace and the first 16 characters of the SHA-256 of what `shasum -a 256 team-<seed>/*` prints in the folder that holds the workspaces. This prints nothing when the 20 workspaces are the ones the test ran on:

```
(cd packages/evals/generated/team-test/chatter-2000 && for s in {3001..3020}; do
  echo "team-$s $(shasum -a 256 team-$s/* | shasum -a 256 | cut -c1-16)"; done) | diff - $R/ws.sha256
```

`rm -r packages/evals/generated` then removes the workspaces, which the repository never keeps.

## The files

- `freeze.json`, with its hash in `freeze.sha256`: the rule, the commits, the seeds, and the hashes of the files that decide the result.
- `final_test.py`: the script that applies the rule. It is the frozen file, byte for byte.
- `run.sh` and `write_freeze.py`: the run's stages and the script that wrote the freeze. They differ from the frozen files only in folder paths: this Mac's paths became `$ROOT`, which the two scripts now read from the environment.
- `final-test.json` and `final-test.txt`: the outcome of each condition.
- `new.jsonl.gz` and `old.jsonl.gz`: every answer, with its model and text. The grades and the evidence each answer was shown are beside them, and the settings of each run are in the `.meta.json` files.
- `practice/`: each practice run against the old app, with its settings in a `.meta.json` file.
- `read-by-hand.md`: the new app's wrong answers to questions about who held a tracker item on a given day, read after the test, with their cause and the fix.
- `on-day-fix/`: the fixed app's answers to those questions, on practice workspaces and on the 40 test questions, with their grades, the commit they ran at, the scripts that picked the questions and compared the runs, and the record of what they cost.
- `spend.jsonl`: what each paid run of the build and the test cost.
- The cassettes of the reading at ingest hold about 1.5 GB, so they are kept on the author's Mac and not here.

## Running it with your own keys

`run.sh` is kept as it ran. `ROOT` names the folder that holds the two checkouts and the run, under the names the script gives them. The paid stages go through the helper its `KEYS` line names, which handed the author's keys to each command. `prepare` and `answers` read `OPENAI_API_KEY`, and `grade` reads `ANTHROPIC_API_KEY`. `generate` and `test` need no key. To use your own keys, export both as "Before you start" in [timeline-comparison.md](../../timeline-comparison.md) shows, and put at the `KEYS` path an executable file that only runs its arguments:

```
#!/bin/sh
exec "$@"
```

# Analysis of fresh.jsonl

11760 answers from 20 workspaces to 1680 questions (changed 800, history 460, unchanged 300, unanswerable 120), by rag-lines, rag-wide, read-all, timeline-full, rag-new, wide-full, decision-index. The grade of the AI grader (claude-sonnet-5-5) decides, and the rule's stands beside it. 720 questions are labelled primary.

## Accuracy by the AI grader

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 0.665 [0.643, 0.688] (1680) | 0.618 [0.583, 0.651] (800) | 0.485 [0.439, 0.530] (460) | 0.937 [0.903, 0.959] (300) | 1.000 [0.969, 1.000] (120) | 0.575 [0.539, 0.611] (720) |
| rag-wide | 0.779 [0.759, 0.798] (1680) | 0.751 [0.720, 0.780] (800) | 0.652 [0.608, 0.694] (460) | 0.960 [0.931, 0.977] (300) | 1.000 [0.969, 1.000] (120) | 0.724 [0.690, 0.755] (720) |
| read-all | 0.978 [0.970, 0.984] (1680) | 0.979 [0.966, 0.987] (800) | 0.972 [0.952, 0.983] (460) | 0.977 [0.953, 0.989] (300) | 1.000 [0.969, 1.000] (120) | 0.976 [0.963, 0.985] (720) |
| timeline-full | 0.643 [0.620, 0.665] (1680) | 0.588 [0.553, 0.621] (800) | 0.454 [0.409, 0.500] (460) | 0.937 [0.903, 0.959] (300) | 1.000 [0.969, 1.000] (120) | 0.542 [0.505, 0.578] (720) |
| rag-new | 0.607 [0.584, 0.630] (1680) | 0.579 [0.544, 0.613] (800) | 0.328 [0.287, 0.372] (460) | 0.953 [0.923, 0.972] (300) | 1.000 [0.969, 1.000] (120) | 0.537 [0.501, 0.574] (720) |
| wide-full | 0.769 [0.748, 0.789] (1680) | 0.734 [0.702, 0.763] (800) | 0.641 [0.596, 0.684] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.704 [0.670, 0.736] (720) |
| decision-index | 0.929 [0.916, 0.940] (1680) | 0.919 [0.898, 0.936] (800) | 0.898 [0.867, 0.922] (460) | 0.977 [0.953, 0.989] (300) | 1.000 [0.969, 1.000] (120) | 0.910 [0.887, 0.929] (720) |

## Accuracy by the rule

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 0.670 [0.647, 0.692] (1680) | 0.621 [0.587, 0.654] (800) | 0.485 [0.439, 0.530] (460) | 0.953 [0.923, 0.972] (300) | 1.000 [0.969, 1.000] (120) | 0.579 [0.543, 0.615] (720) |
| rag-wide | 0.795 [0.775, 0.813] (1680) | 0.772 [0.742, 0.800] (800) | 0.652 [0.608, 0.694] (460) | 0.990 [0.971, 0.997] (300) | 1.000 [0.969, 1.000] (120) | 0.747 [0.714, 0.778] (720) |
| read-all | 0.989 [0.983, 0.993] (1680) | 0.995 [0.987, 0.998] (800) | 0.972 [0.952, 0.983] (460) | 0.997 [0.981, 0.999] (300) | 1.000 [0.969, 1.000] (120) | 0.994 [0.986, 0.998] (720) |
| timeline-full | 0.647 [0.624, 0.670] (1680) | 0.593 [0.558, 0.626] (800) | 0.457 [0.412, 0.502] (460) | 0.943 [0.911, 0.964] (300) | 1.000 [0.969, 1.000] (120) | 0.547 [0.511, 0.583] (720) |
| rag-new | 0.605 [0.581, 0.628] (1680) | 0.581 [0.547, 0.615] (800) | 0.313 [0.272, 0.357] (460) | 0.957 [0.927, 0.975] (300) | 1.000 [0.969, 1.000] (120) | 0.540 [0.504, 0.576] (720) |
| wide-full | 0.779 [0.758, 0.798] (1680) | 0.746 [0.715, 0.775] (800) | 0.641 [0.596, 0.684] (460) | 0.987 [0.966, 0.995] (300) | 1.000 [0.969, 1.000] (120) | 0.718 [0.684, 0.750] (720) |
| decision-index | 0.943 [0.931, 0.954] (1680) | 0.944 [0.926, 0.958] (800) | 0.893 [0.862, 0.918] (460) | 0.997 [0.981, 0.999] (300) | 1.000 [0.969, 1.000] (120) | 0.938 [0.917, 0.953] (720) |

The AI grader and the rule disagree on 120 answers, each listed in `analysis-fresh.disagreements.jsonl`.

## Outcomes

An answer the AI grader calls correct is correct. One it calls incorrect takes the rule's kind of error: outdated (a replaced value given as current), not recorded, made up (an answer where nothing is recorded) or failed, and wrong otherwise.

| Version | Answers | correct | outdated | wrong | not recorded | made up | failed | Outdated share | Outdated share of changed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 1680 | 1118 | 291 | 76 | 195 | 0 | 0 | 0.173 | 0.364 (800) |
| rag-wide | 1680 | 1309 | 179 | 111 | 81 | 0 | 0 | 0.107 | 0.224 (800) |
| read-all | 1680 | 1643 | 1 | 36 | 0 | 0 | 0 | 0.001 | 0.001 (800) |
| timeline-full | 1680 | 1080 | 303 | 106 | 191 | 0 | 0 | 0.180 | 0.379 (800) |
| rag-new | 1680 | 1020 | 325 | 82 | 253 | 0 | 0 | 0.193 | 0.406 (800) |
| wide-full | 1680 | 1292 | 192 | 124 | 72 | 0 | 0 | 0.114 | 0.240 (800) |
| decision-index | 1680 | 1561 | 43 | 71 | 5 | 0 | 0 | 0.026 | 0.054 (800) |

## Paired comparisons

By the AI grader's grade, over the questions both versions answered. The interval is of a paired bootstrap that draws whole workspaces again, 10000 times under the seed 20261207. Holm's correction is applied across the deciding comparisons alone; the others are exploratory.

| Comparison | Questions | Pairs | First only | Second only | Difference | 95% interval | McNemar p | Holm p | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| decision-index vs rag-wide | kind!=changed, kind!=history | 420 | 8 | 3 | 0.012 | [0.000, 0.024] | 0.2266 | - | exploratory |
| decision-index vs rag-wide | kind=history | 460 | 123 | 10 | 0.246 | [0.200, 0.293] | 6.74e-26 | - | exploratory |
| timeline-full vs rag-new | kind!=changed, kind!=history | 420 | 0 | 5 | -0.012 | [-0.021, -0.005] | 0.0625 | - | exploratory |
| timeline-full vs rag-new | kind=history | 460 | 72 | 14 | 0.126 | [0.098, 0.154] | 1.45e-10 | - | exploratory |
| decision-index vs rag-wide | primary, staleContainer=true | 80 | 25 | 3 | 0.275 | [0.150, 0.388] | 2.74e-5 | - | exploratory |
| decision-index vs rag-wide | primary, staleContainer=false | 80 | 23 | 1 | 0.275 | [0.163, 0.388] | 2.98e-6 | - | exploratory |
| decision-index vs rag-wide | primary, lookAlike=echo | 160 | 33 | 1 | 0.200 | [0.144, 0.263] | 4.07e-9 | - | exploratory |
| decision-index vs rag-wide | primary, lookAlike=proposal | 100 | 14 | 3 | 0.110 | [0.040, 0.180] | 0.0127 | - | exploratory |
| decision-index vs rag-wide | primary, lookAlike=narrower | 100 | 27 | 7 | 0.200 | [0.100, 0.310] | 8.21e-4 | - | exploratory |
| decision-index vs rag-wide | primary, lookAlike=none | 360 | 74 | 3 | 0.197 | [0.153, 0.239] | 1.01e-18 | - | exploratory |
| decision-index vs rag-wide | primary, newestShown=yes | 426 | 8 | 8 | 0.000 | [-0.019, 0.019] | 1.0000 | - | exploratory |
| decision-index vs rag-wide | primary, newestShown=no | 294 | 140 | 6 | 0.456 | [0.383, 0.527] | 2.84e-34 | - | exploratory |
| decision-index vs rag-wide | primary, lastChangePlace=chat | 240 | 75 | 7 | 0.283 | [0.212, 0.354] | 1.73e-15 | - | exploratory |
| decision-index vs rag-wide | primary, lastChangePlace=meeting | 240 | 69 | 2 | 0.279 | [0.229, 0.329] | 2.17e-18 | - | exploratory |
| decision-index vs rag-wide | primary, lastChangePlace=document | 240 | 4 | 5 | -0.004 | [-0.025, 0.021] | 1.0000 | - | exploratory |
| decision-index vs rag-wide | primary, lastChangeWording=same | 240 | 13 | 6 | 0.029 | [-0.008, 0.067] | 0.1671 | - | exploratory |
| decision-index vs rag-wide | primary, lastChangeWording=other | 240 | 71 | 5 | 0.275 | [0.212, 0.338] | 5.25e-16 | - | exploratory |
| decision-index vs rag-wide | primary, lastChangeWording=reference | 240 | 64 | 3 | 0.254 | [0.196, 0.321] | 6.80e-16 | - | exploratory |
| timeline-full vs rag-new | primary, staleContainer=true | 80 | 15 | 0 | 0.188 | [0.087, 0.300] | 6.10e-5 | - | exploratory |
| timeline-full vs rag-new | primary, staleContainer=false | 80 | 0 | 1 | -0.013 | [-0.037, 0.000] | 1.0000 | - | exploratory |
| timeline-full vs rag-new | primary, lookAlike=echo | 160 | 12 | 8 | 0.025 | [-0.025, 0.075] | 0.5034 | - | exploratory |
| timeline-full vs rag-new | primary, lookAlike=proposal | 100 | 7 | 8 | -0.010 | [-0.070, 0.050] | 1.0000 | - | exploratory |
| timeline-full vs rag-new | primary, lookAlike=narrower | 100 | 7 | 12 | -0.050 | [-0.140, 0.040] | 0.3593 | - | exploratory |
| timeline-full vs rag-new | primary, lookAlike=none | 360 | 26 | 21 | 0.014 | [-0.028, 0.056] | 0.5601 | - | exploratory |
| timeline-full vs rag-new | primary, newestShown=yes | 426 | 11 | 49 | -0.089 | [-0.119, -0.054] | 7.56e-7 | - | exploratory |
| timeline-full vs rag-new | primary, newestShown=no | 294 | 41 | 0 | 0.139 | [0.106, 0.177] | 9.09e-13 | - | exploratory |
| timeline-full vs rag-new | primary, lastChangePlace=chat | 240 | 25 | 9 | 0.067 | [0.013, 0.125] | 0.0090 | - | exploratory |
| timeline-full vs rag-new | primary, lastChangePlace=meeting | 240 | 27 | 8 | 0.079 | [0.037, 0.121] | 0.0019 | - | exploratory |
| timeline-full vs rag-new | primary, lastChangePlace=document | 240 | 0 | 32 | -0.133 | [-0.163, -0.100] | 4.66e-10 | - | exploratory |
| timeline-full vs rag-new | primary, lastChangeWording=same | 240 | 8 | 26 | -0.075 | [-0.117, -0.029] | 0.0029 | - | exploratory |
| timeline-full vs rag-new | primary, lastChangeWording=other | 240 | 18 | 16 | 0.008 | [-0.037, 0.054] | 0.8642 | - | exploratory |
| timeline-full vs rag-new | primary, lastChangeWording=reference | 240 | 26 | 7 | 0.079 | [0.037, 0.121] | 0.0013 | - | exploratory |
| rag-lines vs rag-new | primary, staleContainer=true | 80 | 31 | 0 | 0.388 | [0.287, 0.487] | 9.31e-10 | 2.79e-9 | deciding |
| rag-lines vs rag-new | primary, staleContainer=false | 80 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| rag-lines vs rag-new | primary, lookAlike=echo | 160 | 9 | 5 | 0.025 | [-0.019, 0.069] | 0.4240 | - | exploratory |
| rag-lines vs rag-new | primary, lookAlike=proposal | 100 | 3 | 0 | 0.030 | [0.000, 0.060] | 0.2500 | - | exploratory |
| rag-lines vs rag-new | primary, lookAlike=narrower | 100 | 5 | 0 | 0.050 | [0.020, 0.090] | 0.0625 | - | exploratory |
| rag-lines vs rag-new | primary, lookAlike=none | 360 | 15 | 0 | 0.042 | [0.025, 0.061] | 6.10e-5 | - | exploratory |
| rag-lines vs rag-new | primary, newestShown=yes | 426 | 32 | 5 | 0.063 | [0.040, 0.083] | 7.43e-6 | - | exploratory |
| rag-lines vs rag-new | primary, newestShown=no | 294 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| rag-lines vs rag-new | primary, lastChangePlace=chat | 240 | 17 | 2 | 0.063 | [0.033, 0.092] | 7.29e-4 | - | exploratory |
| rag-lines vs rag-new | primary, lastChangePlace=meeting | 240 | 14 | 0 | 0.058 | [0.037, 0.083] | 1.22e-4 | - | exploratory |
| rag-lines vs rag-new | primary, lastChangePlace=document | 240 | 1 | 3 | -0.008 | [-0.025, 0.008] | 0.6250 | - | exploratory |
| rag-lines vs rag-new | primary, lastChangeWording=same | 240 | 19 | 2 | 0.071 | [0.046, 0.096] | 2.21e-4 | - | exploratory |
| rag-lines vs rag-new | primary, lastChangeWording=other | 240 | 1 | 2 | -0.004 | [-0.017, 0.008] | 1.0000 | - | exploratory |
| rag-lines vs rag-new | primary, lastChangeWording=reference | 240 | 12 | 1 | 0.046 | [0.021, 0.071] | 0.0034 | - | exploratory |
| decision-index vs timeline-full | primary, staleContainer=true | 80 | 57 | 1 | 0.700 | [0.575, 0.813] | 4.09e-16 | - | exploratory |
| decision-index vs timeline-full | primary, staleContainer=false | 80 | 43 | 1 | 0.525 | [0.425, 0.625] | 5.12e-12 | - | exploratory |
| decision-index vs timeline-full | primary, lookAlike=echo | 160 | 59 | 2 | 0.356 | [0.287, 0.431] | 1.64e-15 | - | exploratory |
| decision-index vs timeline-full | primary, lookAlike=proposal | 100 | 39 | 2 | 0.370 | [0.270, 0.460] | 7.84e-10 | - | exploratory |
| decision-index vs timeline-full | primary, lookAlike=narrower | 100 | 37 | 9 | 0.280 | [0.160, 0.400] | 4.06e-5 | - | exploratory |
| decision-index vs timeline-full | primary, lookAlike=none | 360 | 146 | 3 | 0.397 | [0.356, 0.439] | 1.55e-39 | - | exploratory |
| decision-index vs timeline-full | primary, newestShown=yes | 426 | 69 | 10 | 0.138 | [0.106, 0.168] | 5.54e-12 | - | exploratory |
| decision-index vs timeline-full | primary, newestShown=no | 294 | 212 | 6 | 0.701 | [0.648, 0.751] | 6.79e-55 | - | exploratory |
| decision-index vs timeline-full | primary, lastChangePlace=chat | 240 | 120 | 8 | 0.467 | [0.396, 0.533] | 8.99e-27 | - | exploratory |
| decision-index vs timeline-full | primary, lastChangePlace=meeting | 240 | 130 | 4 | 0.525 | [0.479, 0.571] | 1.22e-33 | - | exploratory |
| decision-index vs timeline-full | primary, lastChangePlace=document | 240 | 31 | 4 | 0.113 | [0.067, 0.154] | 3.47e-6 | - | exploratory |
| decision-index vs timeline-full | primary, lastChangeWording=same | 240 | 52 | 5 | 0.196 | [0.150, 0.242] | 6.40e-11 | - | exploratory |
| decision-index vs timeline-full | primary, lastChangeWording=other | 240 | 91 | 7 | 0.350 | [0.283, 0.408] | 9.44e-20 | - | exploratory |
| decision-index vs timeline-full | primary, lastChangeWording=reference | 240 | 138 | 4 | 0.558 | [0.512, 0.604] | 6.00e-36 | - | exploratory |
| decision-index vs rag-wide | asks=value-before | 240 | 96 | 5 | 0.379 | [0.313, 0.446] | 6.58e-23 | - | exploratory |
| decision-index vs rag-wide | asks=changed-when | 120 | 27 | 5 | 0.183 | [0.108, 0.267] | 1.13e-4 | - | exploratory |
| decision-index vs rag-wide | asks=tracker-now | 80 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs rag-wide | asks=tracker-before | 60 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs rag-wide | asks=tracker-on-day | 40 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs rag-wide | asks=tracker-unchanged | 60 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs rag-wide | asks=unanswerable | 120 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| timeline-full vs rag-new | asks=value-before | 240 | 10 | 11 | -0.004 | [-0.042, 0.033] | 1.0000 | - | exploratory |
| timeline-full vs rag-new | asks=changed-when | 120 | 14 | 3 | 0.092 | [0.033, 0.142] | 0.0127 | - | exploratory |
| timeline-full vs rag-new | asks=tracker-now | 80 | 4 | 0 | 0.050 | [0.013, 0.100] | 0.1250 | - | exploratory |
| timeline-full vs rag-new | asks=tracker-before | 60 | 26 | 0 | 0.433 | [0.300, 0.567] | 2.98e-8 | - | exploratory |
| timeline-full vs rag-new | asks=tracker-on-day | 40 | 22 | 0 | 0.550 | [0.400, 0.700] | 4.77e-7 | - | exploratory |
| timeline-full vs rag-new | asks=tracker-unchanged | 60 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| timeline-full vs rag-new | asks=unanswerable | 120 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| rag-lines vs rag-new | asks=value-before | 240 | 9 | 7 | 0.008 | [-0.021, 0.042] | 0.8036 | - | exploratory |
| rag-lines vs rag-new | asks=changed-when | 120 | 22 | 0 | 0.183 | [0.117, 0.250] | 4.77e-7 | - | exploratory |
| rag-lines vs rag-new | asks=tracker-now | 80 | 4 | 0 | 0.050 | [0.013, 0.100] | 0.1250 | - | exploratory |
| rag-lines vs rag-new | asks=tracker-before | 60 | 26 | 0 | 0.433 | [0.300, 0.567] | 2.98e-8 | - | exploratory |
| rag-lines vs rag-new | asks=tracker-on-day | 40 | 22 | 0 | 0.550 | [0.400, 0.700] | 4.77e-7 | - | exploratory |
| rag-lines vs rag-new | asks=tracker-unchanged | 60 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| rag-lines vs rag-new | asks=unanswerable | 120 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs timeline-full | asks=value-before | 240 | 148 | 3 | 0.604 | [0.521, 0.688] | 4.02e-40 | - | exploratory |
| decision-index vs timeline-full | asks=changed-when | 120 | 60 | 1 | 0.492 | [0.408, 0.575] | 5.38e-17 | - | exploratory |
| decision-index vs timeline-full | asks=tracker-now | 80 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs timeline-full | asks=tracker-before | 60 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs timeline-full | asks=tracker-on-day | 40 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs timeline-full | asks=tracker-unchanged | 60 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| decision-index vs timeline-full | asks=unanswerable | 120 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| read-all vs decision-index | primary | 720 | 52 | 4 | 0.067 | [0.049, 0.085] | 1.10e-11 | - | exploratory |
| rag-wide vs rag-lines | primary | 720 | 118 | 11 | 0.149 | [0.125, 0.172] | 8.61e-24 | - | exploratory |
| timeline-full vs rag-lines | primary | 720 | 45 | 69 | -0.033 | [-0.064, -0.003] | 0.0308 | - | exploratory |
| wide-full vs timeline-full | primary | 720 | 126 | 9 | 0.163 | [0.140, 0.183] | 1.54e-27 | - | exploratory |
| rag-lines vs rag-new | primary | 720 | 32 | 5 | 0.037 | [0.024, 0.049] | 7.43e-6 | - | exploratory |
| rag-wide vs rag-new | primary | 720 | 145 | 11 | 0.186 | [0.160, 0.214] | 5.50e-31 | - | exploratory |
| decision-index vs rag-new | primary | 720 | 281 | 13 | 0.372 | [0.347, 0.399] | 9.91e-67 | - | exploratory |
| read-all vs rag-wide | primary | 720 | 187 | 5 | 0.253 | [0.229, 0.274] | 6.75e-49 | - | exploratory |
| decision-index vs rag-wide | primary | 720 | 148 | 14 | 0.186 | [0.154, 0.219] | 2.08e-29 | 8.33e-29 | deciding |
| decision-index vs timeline-full | primary | 720 | 281 | 16 | 0.368 | [0.338, 0.399] | 9.67e-64 | 5.80e-63 | deciding |
| decision-index vs wide-full | primary | 720 | 167 | 19 | 0.206 | [0.165, 0.243] | 9.63e-31 | 4.81e-30 | deciding |
| timeline-full vs rag-new | primary | 720 | 52 | 49 | 0.004 | [-0.025, 0.036] | 0.8424 | 0.8424 | deciding |
| wide-full vs rag-wide | primary | 720 | 34 | 48 | -0.019 | [-0.044, 0.007] | 0.1507 | 0.3014 | deciding |

## Time and cost

The time is of the search and the answer together, over the answers that did not fail; tokens are over every answer, and dollars over those that have a cost.

| Version | Answers | Median ms | 95th percentile ms | Mean input tokens | Mean output tokens | Dollars an answer | Dollars |
| --- | --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 1680 | 1137 | 1385 | 1992.4 | 34.2 | 0.004327 | 7.2686 |
| rag-wide | 1680 | 1408 | 1701 | 5420.5 | 35.9 | 0.011200 | 18.8159 |
| read-all | 1680 | 1399 | 3877 | 148492.1 | 38.9 | 0.023979 | 40.2843 |
| timeline-full | 1680 | 1142 | 1392 | 2170.4 | 34.4 | 0.004684 | 7.8699 |
| rag-new | 1680 | 1123 | 1380 | 1904.7 | 33.4 | 0.004144 | 6.9615 |
| wide-full | 1680 | 1628 | 1987 | 5651.6 | 36.2 | 0.011666 | 19.5981 |
| decision-index | 1680 | 1011 | 1261 | 5076.6 | 36.8 | 0.010522 | 17.6761 |

## Citations

Precision and recall against each question's gold evidence, an answer that cites nothing having no precision; and the answers to changed questions that cite a source of a replaced value and none of the answer as it stands.

| Version | Precision | Recall | Cite only outdated |
| --- | --- | --- | --- |
| rag-lines | 0.503 (1365) | 0.573 (1560) | 291 of 800 |
| rag-wide | 0.486 (1479) | 0.710 (1560) | 179 of 800 |
| read-all | 0.787 (1560) | 0.906 (1560) | 1 of 800 |
| timeline-full | 0.477 (1369) | 0.533 (1560) | 319 of 800 |
| rag-new | 0.458 (1307) | 0.536 (1560) | 326 of 800 |
| wide-full | 0.470 (1488) | 0.683 (1560) | 202 of 800 |
| decision-index | 0.510 (1555) | 0.864 (1560) | 43 of 800 |

## The AI grader against the grades by hand

0 of the 0 grades by hand are of answers that did not fail. Weighting: post-stratified: each grade by hand stands for the answers of its stratum over the grades by hand in that stratum, so that the weighted figures estimate the agreement over every answer that did not fail; the raw figures count the grades as they are. 11760 answers lie in strata no grade by hand fell in.

Counted, with the weighted estimate of the answers beside each cell:

|  | Hand: correct | Hand: incorrect |
| --- | --- | --- |
| Grader: correct | 0 (0.0) | 0 (0.0) |
| Grader: incorrect | 0 (0.0) | 0 (0.0) |

| Version | Graded | Both correct | Grader only | Hand only | Both incorrect | Agreement | Kappa | Weighted agreement | Weighted kappa |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| rag-wide | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| read-all | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| timeline-full | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| rag-new | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| wide-full | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| decision-index | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| all | 0 | 0 | 0 | 0 | 0 | - | - | - | - |

By stratum, counted:

| Stratum | Answers | Graded | Weight | Both correct | Grader only | Hand only | Both incorrect | Agreement | Kappa |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| incorrect | 2737 | 0 | - | 0 | 0 | 0 | 0 | - | - |
| disputed | 2632 | 0 | - | 0 | 0 | 0 | 0 | - | - |
| settled | 6391 | 0 | - | 0 | 0 | 0 | 0 | - | - |

## The draw for grading by hand

200 answers asked for, drawn by stratum under the seed 20261207 and mixed, listed in `analysis-fresh.hand-draw.jsonl` for `pnpm eval hand-grade <answers file> --workspace <dir> ... --drawn analysis-fresh.hand-draw.jsonl`, which shows nothing of an answer's version or stratum. The weight is how many answers each drawn answer stands for.

| Stratum | Meaning | Share | Answers | Drawn | Weight |
| --- | --- | --- | --- | --- | --- |
| incorrect | the AI grader called the answer incorrect | 0.40 | 2737 | 80 | 34.212 |
| disputed | the AI grader called the answer correct and the answer of another version to its question incorrect | 0.30 | 2632 | 60 | 43.867 |
| settled | the AI grader called the answer correct and the answers of every version to its question correct | 0.30 | 6391 | 60 | 106.517 |

## Slices

Accuracy by the AI grader, with the number of answers, by each value of every label the questions carry and by whether the newest statement of the gold answer was among the excerpts shown (`none` where a slice does not apply).

### asks

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| changed-when | 120 | 0.508 (120) | 0.725 (120) | 0.967 (120) | 0.417 (120) | 0.325 (120) | 0.700 (120) | 0.908 (120) |
| tracker-before | 60 | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 0.567 (60) | 1.000 (60) | 1.000 (60) |
| tracker-now | 80 | 1.000 (80) | 1.000 (80) | 1.000 (80) | 1.000 (80) | 0.950 (80) | 1.000 (80) | 1.000 (80) |
| tracker-on-day | 40 | 1.000 (40) | 1.000 (40) | 1.000 (40) | 1.000 (40) | 0.450 (40) | 1.000 (40) | 1.000 (40) |
| tracker-unchanged | 60 | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) |
| unanswerable | 120 | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) |
| value-before | 240 | 0.258 (240) | 0.471 (240) | 0.963 (240) | 0.246 (240) | 0.250 (240) | 0.463 (240) | 0.850 (240) |
| value-now | 960 | 0.661 (960) | 0.780 (960) | 0.975 (960) | 0.636 (960) | 0.639 (960) | 0.768 (960) | 0.925 (960) |

### changes

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 240 | 0.921 (240) | 0.950 (240) | 0.971 (240) | 0.921 (240) | 0.942 (240) | 0.958 (240) | 0.971 (240) |
| 1 | 548 | 0.502 (548) | 0.686 (548) | 0.960 (548) | 0.480 (548) | 0.456 (548) | 0.681 (548) | 0.912 (548) |
| 2 | 353 | 0.504 (353) | 0.660 (353) | 0.983 (353) | 0.456 (353) | 0.459 (353) | 0.635 (353) | 0.856 (353) |
| 4 | 179 | 0.469 (179) | 0.626 (179) | 0.989 (179) | 0.419 (179) | 0.413 (179) | 0.587 (179) | 0.927 (179) |
| none | 360 | 1.000 (360) | 1.000 (360) | 1.000 (360) | 1.000 (360) | 0.856 (360) | 1.000 (360) | 1.000 (360) |

### daysSinceLastChange

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 49 | 0.367 (49) | 0.612 (49) | 0.980 (49) | 0.367 (49) | 0.327 (49) | 0.612 (49) | 0.776 (49) |
| 5 | 23 | 0.391 (23) | 0.652 (23) | 1.000 (23) | 0.348 (23) | 0.348 (23) | 0.609 (23) | 0.870 (23) |
| 6 | 12 | 0.667 (12) | 0.917 (12) | 0.833 (12) | 0.583 (12) | 0.500 (12) | 0.917 (12) | 0.833 (12) |
| 9 | 9 | 0.667 (9) | 0.778 (9) | 1.000 (9) | 0.444 (9) | 0.667 (9) | 0.556 (9) | 0.889 (9) |
| 10 | 47 | 0.447 (47) | 0.596 (47) | 0.872 (47) | 0.426 (47) | 0.447 (47) | 0.617 (47) | 0.830 (47) |
| 11 | 27 | 0.259 (27) | 0.556 (27) | 0.963 (27) | 0.259 (27) | 0.296 (27) | 0.481 (27) | 0.889 (27) |
| 12 | 27 | 0.407 (27) | 0.519 (27) | 0.963 (27) | 0.370 (27) | 0.370 (27) | 0.519 (27) | 0.852 (27) |
| 13 | 16 | 0.563 (16) | 0.688 (16) | 1.000 (16) | 0.563 (16) | 0.500 (16) | 0.688 (16) | 0.813 (16) |
| 16 | 17 | 0.412 (17) | 0.471 (17) | 1.000 (17) | 0.412 (17) | 0.294 (17) | 0.529 (17) | 0.941 (17) |
| 17 | 35 | 0.371 (35) | 0.714 (35) | 0.943 (35) | 0.314 (35) | 0.314 (35) | 0.600 (35) | 0.886 (35) |
| 18 | 18 | 0.278 (18) | 0.500 (18) | 0.944 (18) | 0.222 (18) | 0.278 (18) | 0.444 (18) | 0.833 (18) |
| 19 | 31 | 0.452 (31) | 0.645 (31) | 0.968 (31) | 0.387 (31) | 0.355 (31) | 0.645 (31) | 0.839 (31) |
| 20 | 17 | 0.588 (17) | 0.765 (17) | 1.000 (17) | 0.647 (17) | 0.529 (17) | 0.824 (17) | 0.882 (17) |
| 23 | 11 | 0.455 (11) | 0.636 (11) | 1.000 (11) | 0.364 (11) | 0.455 (11) | 0.455 (11) | 1.000 (11) |
| 24 | 30 | 0.367 (30) | 0.700 (30) | 1.000 (30) | 0.333 (30) | 0.300 (30) | 0.633 (30) | 0.867 (30) |
| 25 | 38 | 0.316 (38) | 0.553 (38) | 1.000 (38) | 0.289 (38) | 0.289 (38) | 0.605 (38) | 0.842 (38) |
| 26 | 43 | 0.302 (43) | 0.395 (43) | 1.000 (43) | 0.256 (43) | 0.140 (43) | 0.465 (43) | 1.000 (43) |
| 27 | 11 | 0.455 (11) | 0.818 (11) | 1.000 (11) | 0.545 (11) | 0.364 (11) | 0.818 (11) | 1.000 (11) |
| 30 | 25 | 0.480 (25) | 0.760 (25) | 1.000 (25) | 0.440 (25) | 0.360 (25) | 0.800 (25) | 0.960 (25) |
| 31 | 50 | 0.440 (50) | 0.700 (50) | 1.000 (50) | 0.440 (50) | 0.440 (50) | 0.740 (50) | 0.960 (50) |
| 32 | 37 | 0.676 (37) | 0.838 (37) | 1.000 (37) | 0.703 (37) | 0.622 (37) | 0.811 (37) | 1.000 (37) |
| 33 | 31 | 0.548 (31) | 0.613 (31) | 1.000 (31) | 0.323 (31) | 0.452 (31) | 0.516 (31) | 1.000 (31) |
| 34 | 13 | 0.538 (13) | 0.692 (13) | 1.000 (13) | 0.462 (13) | 0.462 (13) | 0.692 (13) | 0.846 (13) |
| 37 | 26 | 0.577 (26) | 0.538 (26) | 0.923 (26) | 0.385 (26) | 0.538 (26) | 0.500 (26) | 0.769 (26) |
| 38 | 28 | 0.571 (28) | 0.643 (28) | 0.929 (28) | 0.714 (28) | 0.464 (28) | 0.786 (28) | 0.893 (28) |
| 39 | 25 | 0.320 (25) | 0.560 (25) | 0.960 (25) | 0.360 (25) | 0.320 (25) | 0.600 (25) | 0.920 (25) |
| 40 | 19 | 0.421 (19) | 0.684 (19) | 0.895 (19) | 0.421 (19) | 0.421 (19) | 0.789 (19) | 0.895 (19) |
| 41 | 11 | 0.727 (11) | 0.818 (11) | 1.000 (11) | 0.455 (11) | 0.727 (11) | 0.545 (11) | 1.000 (11) |
| 44 | 22 | 0.818 (22) | 0.864 (22) | 1.000 (22) | 0.727 (22) | 0.727 (22) | 0.773 (22) | 1.000 (22) |
| 45 | 35 | 0.343 (35) | 0.514 (35) | 0.943 (35) | 0.514 (35) | 0.371 (35) | 0.686 (35) | 0.857 (35) |
| 46 | 29 | 0.759 (29) | 0.759 (29) | 1.000 (29) | 0.759 (29) | 0.724 (29) | 0.759 (29) | 0.931 (29) |
| 47 | 28 | 0.357 (28) | 0.607 (28) | 1.000 (28) | 0.393 (28) | 0.357 (28) | 0.571 (28) | 0.857 (28) |
| 48 | 16 | 0.750 (16) | 0.813 (16) | 0.938 (16) | 0.500 (16) | 0.750 (16) | 0.500 (16) | 0.750 (16) |
| 51 | 12 | 0.833 (12) | 1.000 (12) | 1.000 (12) | 0.583 (12) | 0.750 (12) | 0.750 (12) | 1.000 (12) |
| 52 | 28 | 0.571 (28) | 0.714 (28) | 1.000 (28) | 0.429 (28) | 0.571 (28) | 0.464 (28) | 0.929 (28) |
| 53 | 26 | 0.577 (26) | 0.654 (26) | 1.000 (26) | 0.577 (26) | 0.538 (26) | 0.692 (26) | 0.885 (26) |
| 54 | 19 | 0.632 (19) | 0.789 (19) | 1.000 (19) | 0.684 (19) | 0.632 (19) | 0.842 (19) | 0.842 (19) |
| 55 | 14 | 0.714 (14) | 0.857 (14) | 0.929 (14) | 0.571 (14) | 0.571 (14) | 0.643 (14) | 0.929 (14) |
| 58 | 18 | 0.556 (18) | 0.722 (18) | 1.000 (18) | 0.444 (18) | 0.444 (18) | 0.722 (18) | 0.889 (18) |
| 59 | 23 | 0.348 (23) | 0.478 (23) | 0.870 (23) | 0.348 (23) | 0.348 (23) | 0.435 (23) | 0.739 (23) |
| 60 | 19 | 0.684 (19) | 0.842 (19) | 1.000 (19) | 0.632 (19) | 0.632 (19) | 0.842 (19) | 1.000 (19) |
| 61 | 12 | 0.667 (12) | 0.917 (12) | 1.000 (12) | 0.667 (12) | 0.667 (12) | 0.833 (12) | 1.000 (12) |
| 62 | 13 | 1.000 (13) | 1.000 (13) | 1.000 (13) | 0.846 (13) | 0.923 (13) | 1.000 (13) | 1.000 (13) |
| 65 | 8 | 0.625 (8) | 0.750 (8) | 1.000 (8) | 0.500 (8) | 0.625 (8) | 0.625 (8) | 1.000 (8) |
| 66 | 8 | 0.500 (8) | 0.625 (8) | 0.875 (8) | 0.500 (8) | 0.375 (8) | 0.625 (8) | 0.875 (8) |
| 67 | 8 | 0.500 (8) | 0.750 (8) | 1.000 (8) | 0.375 (8) | 0.375 (8) | 0.625 (8) | 1.000 (8) |
| 68 | 7 | 0.857 (7) | 0.857 (7) | 1.000 (7) | 0.857 (7) | 0.857 (7) | 0.857 (7) | 0.857 (7) |
| 69 | 1 | 0.000 (1) | 0.000 (1) | 1.000 (1) | 1.000 (1) | 0.000 (1) | 1.000 (1) | 1.000 (1) |
| 73 | 4 | 0.750 (4) | 0.750 (4) | 1.000 (4) | 0.750 (4) | 0.500 (4) | 1.000 (4) | 1.000 (4) |
| 74 | 3 | 1.000 (3) | 1.000 (3) | 1.000 (3) | 1.000 (3) | 1.000 (3) | 1.000 (3) | 1.000 (3) |
| 75 | 1 | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) |
| none | 600 | 0.968 (600) | 0.980 (600) | 0.988 (600) | 0.968 (600) | 0.890 (600) | 0.983 (600) | 0.988 (600) |

### firstPlace

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| chat | 425 | 0.588 (425) | 0.713 (425) | 0.969 (425) | 0.558 (425) | 0.581 (425) | 0.675 (425) | 0.894 (425) |
| document | 437 | 0.604 (437) | 0.732 (437) | 0.968 (437) | 0.535 (437) | 0.506 (437) | 0.735 (437) | 0.918 (437) |
| meeting | 458 | 0.533 (458) | 0.712 (458) | 0.978 (458) | 0.544 (458) | 0.533 (458) | 0.707 (458) | 0.917 (458) |
| none | 360 | 1.000 (360) | 1.000 (360) | 1.000 (360) | 1.000 (360) | 0.856 (360) | 1.000 (360) | 1.000 (360) |

### lastChangePlace

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| chat | 352 | 0.349 (352) | 0.548 (352) | 0.980 (352) | 0.349 (352) | 0.298 (352) | 0.563 (352) | 0.866 (352) |
| document | 356 | 0.834 (356) | 0.885 (356) | 0.983 (356) | 0.711 (356) | 0.787 (356) | 0.795 (356) | 0.935 (356) |
| meeting | 372 | 0.315 (372) | 0.573 (372) | 0.954 (372) | 0.331 (372) | 0.272 (372) | 0.594 (372) | 0.887 (372) |
| none | 600 | 0.968 (600) | 0.980 (600) | 0.988 (600) | 0.968 (600) | 0.890 (600) | 0.983 (600) | 0.988 (600) |

### lastChangeWording

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| other | 367 | 0.433 (367) | 0.545 (367) | 0.978 (367) | 0.420 (367) | 0.411 (367) | 0.561 (367) | 0.850 (367) |
| reference | 368 | 0.318 (368) | 0.636 (368) | 0.965 (368) | 0.334 (368) | 0.277 (368) | 0.641 (368) | 0.894 (368) |
| same | 345 | 0.757 (345) | 0.832 (345) | 0.974 (345) | 0.643 (345) | 0.675 (345) | 0.754 (345) | 0.948 (345) |
| none | 600 | 0.968 (600) | 0.980 (600) | 0.988 (600) | 0.968 (600) | 0.890 (600) | 0.983 (600) | 0.988 (600) |

### lookAlike

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| echo | 247 | 0.474 (247) | 0.676 (247) | 0.996 (247) | 0.466 (247) | 0.445 (247) | 0.652 (247) | 0.931 (247) |
| narrower | 209 | 0.584 (209) | 0.603 (209) | 0.842 (209) | 0.545 (209) | 0.584 (209) | 0.622 (209) | 0.718 (209) |
| proposal | 218 | 0.656 (218) | 0.835 (218) | 0.995 (218) | 0.628 (218) | 0.624 (218) | 0.789 (218) | 0.959 (218) |
| none | 1006 | 0.732 (1006) | 0.829 (1006) | 0.998 (1006) | 0.710 (1006) | 0.648 (1006) | 0.824 (1006) | 0.966 (1006) |

### primary

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| false | 960 | 0.733 (960) | 0.821 (960) | 0.979 (960) | 0.719 (960) | 0.659 (960) | 0.818 (960) | 0.944 (960) |
| true | 720 | 0.575 (720) | 0.724 (720) | 0.976 (720) | 0.542 (720) | 0.537 (720) | 0.704 (720) | 0.910 (720) |

### project

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Attachment store migration | 98 | 0.653 (98) | 0.786 (98) | 0.949 (98) | 0.643 (98) | 0.622 (98) | 0.796 (98) | 0.898 (98) |
| Build acceleration | 140 | 0.643 (140) | 0.764 (140) | 0.979 (140) | 0.600 (140) | 0.600 (140) | 0.729 (140) | 0.900 (140) |
| Build speed-up | 98 | 0.592 (98) | 0.653 (98) | 0.990 (98) | 0.602 (98) | 0.561 (98) | 0.643 (98) | 0.908 (98) |
| Database upgrade | 70 | 0.557 (70) | 0.729 (70) | 1.000 (70) | 0.543 (70) | 0.543 (70) | 0.714 (70) | 0.957 (70) |
| File storage move | 112 | 0.589 (112) | 0.759 (112) | 0.946 (112) | 0.589 (112) | 0.518 (112) | 0.741 (112) | 0.902 (112) |
| Localization rollout | 112 | 0.696 (112) | 0.848 (112) | 1.000 (112) | 0.723 (112) | 0.634 (112) | 0.875 (112) | 0.920 (112) |
| Metrics and logs move | 98 | 0.724 (98) | 0.827 (98) | 0.969 (98) | 0.673 (98) | 0.684 (98) | 0.776 (98) | 0.908 (98) |
| Multi-language launch | 84 | 0.750 (84) | 0.845 (84) | 0.988 (84) | 0.679 (84) | 0.619 (84) | 0.821 (84) | 0.964 (84) |
| New onboarding flow | 84 | 0.667 (84) | 0.738 (84) | 0.952 (84) | 0.690 (84) | 0.607 (84) | 0.738 (84) | 0.940 (84) |
| Observability migration | 126 | 0.698 (126) | 0.770 (126) | 0.976 (126) | 0.690 (126) | 0.643 (126) | 0.770 (126) | 0.921 (126) |
| Partner API relaunch | 98 | 0.755 (98) | 0.816 (98) | 0.949 (98) | 0.633 (98) | 0.643 (98) | 0.827 (98) | 0.949 (98) |
| Primary database move | 112 | 0.741 (112) | 0.813 (112) | 1.000 (112) | 0.696 (112) | 0.679 (112) | 0.813 (112) | 0.946 (112) |
| Public API v2 | 112 | 0.625 (112) | 0.768 (112) | 0.991 (112) | 0.616 (112) | 0.545 (112) | 0.786 (112) | 0.955 (112) |
| Search relaunch | 70 | 0.629 (70) | 0.757 (70) | 1.000 (70) | 0.586 (70) | 0.557 (70) | 0.743 (70) | 0.943 (70) |
| Search rewrite | 98 | 0.633 (98) | 0.735 (98) | 1.000 (98) | 0.633 (98) | 0.592 (98) | 0.745 (98) | 0.980 (98) |
| Signup redesign | 168 | 0.667 (168) | 0.815 (168) | 0.970 (168) | 0.649 (168) | 0.625 (168) | 0.768 (168) | 0.917 (168) |

### staleContainer

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| false | 124 | 0.395 (124) | 0.645 (124) | 0.968 (124) | 0.403 (124) | 0.403 (124) | 0.653 (124) | 0.919 (124) |
| true | 124 | 0.339 (124) | 0.548 (124) | 0.960 (124) | 0.169 (124) | 0.040 (124) | 0.548 (124) | 0.863 (124) |
| none | 1432 | 0.717 (1432) | 0.811 (1432) | 0.980 (1432) | 0.705 (1432) | 0.674 (1432) | 0.798 (1432) | 0.936 (1432) |

### newestShown

| Value | Questions | rag-lines | rag-wide | read-all | timeline-full | rag-new | wide-full | decision-index |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| no | 518 | 0.091 (518) | 0.419 (518) | 0.973 (518) | 0.178 (518) | 0.069 (518) | 0.461 (518) | 0.846 (518) |
| yes | 1042 | 0.913 (1042) | 0.933 (1042) | 0.978 (1042) | 0.833 (1042) | 0.829 (1042) | 0.895 (1042) | 0.963 (1042) |
| none | 120 | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) |

## Accuracy against time

One point a version: the median time of its answers on a log scale, against its accuracy on the primary questions questions. `analysis-fresh.chart.tex` is a pgfplots picture to \input in a document that loads pgfplots, and `analysis-fresh.chart.csv` holds its points.

| Version | Median ms | Accuracy | 95% interval | Answers |
| --- | --- | --- | --- | --- |
| rag-lines | 1137 | 0.575 | [0.539, 0.611] | 720 |
| rag-wide | 1408 | 0.724 | [0.690, 0.755] | 720 |
| read-all | 1399 | 0.976 | [0.963, 0.985] | 720 |
| timeline-full | 1142 | 0.542 | [0.505, 0.578] | 720 |
| rag-new | 1123 | 0.537 | [0.501, 0.574] | 720 |
| wide-full | 1628 | 0.704 | [0.670, 0.736] | 720 |
| decision-index | 1011 | 0.910 | [0.887, 0.929] | 720 |

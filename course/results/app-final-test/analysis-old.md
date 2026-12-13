# Analysis of old.jsonl

1680 answers from 20 workspaces to 1680 questions (changed 800, history 460, unchanged 300, unanswerable 120), by product. The grade of the AI grader (claude-sonnet-5-5) decides, and the rule's stands beside it. 720 questions are labelled primary.

## Accuracy by the AI grader

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| product | 0.545 [0.521, 0.568] (1680) | 0.416 [0.383, 0.451] (800) | 0.450 [0.405, 0.496] (460) | 0.850 [0.805, 0.886] (300) | 1.000 [0.969, 1.000] (120) | 0.351 [0.317, 0.387] (720) |

## Accuracy by the rule

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| product | 0.645 [0.621, 0.667] (1680) | 0.581 [0.547, 0.615] (800) | 0.522 [0.476, 0.567] (460) | 0.860 [0.816, 0.895] (300) | 1.000 [0.969, 1.000] (120) | 0.535 [0.498, 0.571] (720) |

The AI grader and the rule disagree on 168 answers, each listed in `analysis-old.disagreements.jsonl`.

## Outcomes

An answer the AI grader calls correct is correct. One it calls incorrect takes the rule's kind of error: outdated (a replaced value given as current), not recorded, made up (an answer where nothing is recorded) or failed, and wrong otherwise.

| Version | Answers | correct | outdated | wrong | not recorded | made up | failed | Outdated share | Outdated share of changed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| product | 1680 | 915 | 260 | 239 | 266 | 0 | 0 | 0.155 | 0.325 (800) |

## Paired comparisons

By the AI grader's grade, over the questions both versions answered. The interval is of a paired bootstrap that draws whole workspaces again, 10000 times under the seed 20261207. Holm's correction is applied across the deciding comparisons alone; the others are exploratory.

| Comparison | Questions | Pairs | First only | Second only | Difference | 95% interval | McNemar p | Holm p | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

## Time and cost

The time is of the search and the answer together, over the answers that did not fail; tokens are over every answer, and dollars over those that have a cost.

| Version | Answers | Median ms | 95th percentile ms | Mean input tokens | Mean output tokens | Dollars an answer | Dollars |
| --- | --- | --- | --- | --- | --- | --- | --- |
| product | 1680 | 1657 | 2759 | 5274.9 | 72.3 | 0.005433 | 9.1007 |

## Citations

Precision and recall against each question's gold evidence, an answer that cites nothing having no precision; and the answers to changed questions that cite a source of a replaced value and none of the answer as it stands.

| Version | Precision | Recall | Cite only outdated |
| --- | --- | --- | --- |
| product | 0.372 (1294) | 0.479 (1560) | 320 of 800 |

## The AI grader against the grades by hand

0 of the 0 grades by hand are of answers that did not fail. Weighting: post-stratified: each grade by hand stands for the answers of its stratum over the grades by hand in that stratum, so that the weighted figures estimate the agreement over every answer that did not fail; the raw figures count the grades as they are. 1680 answers lie in strata no grade by hand fell in.

Counted, with the weighted estimate of the answers beside each cell:

|  | Hand: correct | Hand: incorrect |
| --- | --- | --- |
| Grader: correct | 0 (0.0) | 0 (0.0) |
| Grader: incorrect | 0 (0.0) | 0 (0.0) |

| Version | Graded | Both correct | Grader only | Hand only | Both incorrect | Agreement | Kappa | Weighted agreement | Weighted kappa |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| product | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| all | 0 | 0 | 0 | 0 | 0 | - | - | - | - |

By stratum, counted:

| Stratum | Answers | Graded | Weight | Both correct | Grader only | Hand only | Both incorrect | Agreement | Kappa |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| incorrect | 765 | 0 | - | 0 | 0 | 0 | 0 | - | - |
| disputed | 0 | 0 | - | 0 | 0 | 0 | 0 | - | - |
| settled | 915 | 0 | - | 0 | 0 | 0 | 0 | - | - |

## The draw for grading by hand

200 answers asked for, drawn by stratum under the seed 20261207 and mixed, listed in `analysis-old.hand-draw.jsonl` for `pnpm eval hand-grade <answers file> --workspace <dir> ... --drawn analysis-old.hand-draw.jsonl`, which shows nothing of an answer's version or stratum. The weight is how many answers each drawn answer stands for.

| Stratum | Meaning | Share | Answers | Drawn | Weight |
| --- | --- | --- | --- | --- | --- |
| incorrect | the AI grader called the answer incorrect | 0.40 | 765 | 115 | 6.652 |
| disputed | the AI grader called the answer correct and the answer of another version to its question incorrect | 0.30 | 0 | 0 | - |
| settled | the AI grader called the answer correct and the answers of every version to its question correct | 0.30 | 915 | 85 | 10.765 |

## Slices

Accuracy by the AI grader, with the number of answers, by each value of every label the questions carry and by whether the newest statement of the gold answer was among the excerpts shown (`none` where a slice does not apply).

### asks

| Value | Questions | product |
| --- | --- | --- |
| changed-when | 120 | 0.425 (120) |
| tracker-before | 60 | 1.000 (60) |
| tracker-now | 80 | 1.000 (80) |
| tracker-on-day | 40 | 0.975 (40) |
| tracker-unchanged | 60 | 1.000 (60) |
| unanswerable | 120 | 1.000 (120) |
| value-before | 240 | 0.237 (240) |
| value-now | 960 | 0.467 (960) |

### changes

| Value | Questions | product |
| --- | --- | --- |
| 0 | 240 | 0.813 (240) |
| 1 | 523 | 0.346 (523) |
| 2 | 372 | 0.331 (372) |
| 4 | 185 | 0.308 (185) |
| none | 360 | 0.997 (360) |

### daysSinceLastChange

| Value | Questions | product |
| --- | --- | --- |
| 4 | 27 | 0.370 (27) |
| 5 | 34 | 0.176 (34) |
| 6 | 24 | 0.292 (24) |
| 9 | 10 | 0.300 (10) |
| 10 | 39 | 0.256 (39) |
| 11 | 32 | 0.250 (32) |
| 12 | 34 | 0.382 (34) |
| 13 | 16 | 0.250 (16) |
| 16 | 13 | 0.538 (13) |
| 17 | 29 | 0.172 (29) |
| 18 | 36 | 0.250 (36) |
| 19 | 24 | 0.250 (24) |
| 20 | 15 | 0.200 (15) |
| 23 | 9 | 0.444 (9) |
| 24 | 36 | 0.250 (36) |
| 25 | 22 | 0.273 (22) |
| 26 | 35 | 0.229 (35) |
| 27 | 23 | 0.435 (23) |
| 30 | 21 | 0.286 (21) |
| 31 | 25 | 0.200 (25) |
| 32 | 49 | 0.347 (49) |
| 33 | 34 | 0.176 (34) |
| 34 | 18 | 0.556 (18) |
| 37 | 12 | 0.167 (12) |
| 38 | 49 | 0.510 (49) |
| 39 | 39 | 0.333 (39) |
| 40 | 26 | 0.269 (26) |
| 41 | 20 | 0.800 (20) |
| 44 | 10 | 0.700 (10) |
| 45 | 33 | 0.333 (33) |
| 46 | 29 | 0.414 (29) |
| 47 | 17 | 0.412 (17) |
| 48 | 18 | 0.444 (18) |
| 51 | 13 | 0.231 (13) |
| 52 | 34 | 0.324 (34) |
| 53 | 21 | 0.143 (21) |
| 54 | 30 | 0.400 (30) |
| 55 | 18 | 0.611 (18) |
| 58 | 9 | 0.222 (9) |
| 59 | 28 | 0.429 (28) |
| 60 | 19 | 0.526 (19) |
| 61 | 14 | 0.357 (14) |
| 62 | 5 | 0.400 (5) |
| 65 | 5 | 0.400 (5) |
| 66 | 4 | 0.250 (4) |
| 67 | 10 | 0.200 (10) |
| 68 | 3 | 0.333 (3) |
| 69 | 4 | 0.500 (4) |
| 72 | 1 | 0.000 (1) |
| 74 | 2 | 0.500 (2) |
| 75 | 2 | 0.500 (2) |
| none | 600 | 0.923 (600) |

### firstPlace

| Value | Questions | product |
| --- | --- | --- |
| chat | 436 | 0.399 (436) |
| document | 425 | 0.388 (425) |
| meeting | 459 | 0.473 (459) |
| none | 360 | 0.997 (360) |

### lastChangePlace

| Value | Questions | product |
| --- | --- | --- |
| chat | 357 | 0.286 (357) |
| document | 355 | 0.513 (355) |
| meeting | 368 | 0.209 (368) |
| none | 600 | 0.923 (600) |

### lastChangeWording

| Value | Questions | product |
| --- | --- | --- |
| other | 362 | 0.260 (362) |
| reference | 360 | 0.219 (360) |
| same | 358 | 0.525 (358) |
| none | 600 | 0.923 (600) |

### lookAlike

| Value | Questions | product |
| --- | --- | --- |
| echo | 242 | 0.331 (242) |
| narrower | 210 | 0.452 (210) |
| proposal | 214 | 0.519 (214) |
| none | 1014 | 0.620 (1014) |

### primary

| Value | Questions | product |
| --- | --- | --- |
| false | 960 | 0.690 (960) |
| true | 720 | 0.351 (720) |

### project

| Value | Questions | product |
| --- | --- | --- |
| Attachment store migration | 98 | 0.592 (98) |
| Build acceleration | 112 | 0.580 (112) |
| Build speed-up | 112 | 0.545 (112) |
| Database upgrade | 126 | 0.587 (126) |
| File storage move | 112 | 0.545 (112) |
| Localization rollout | 154 | 0.604 (154) |
| Metrics and logs move | 112 | 0.563 (112) |
| Multi-language launch | 56 | 0.500 (56) |
| New onboarding flow | 154 | 0.591 (154) |
| Observability migration | 70 | 0.457 (70) |
| Partner API relaunch | 56 | 0.536 (56) |
| Primary database move | 98 | 0.571 (98) |
| Public API v2 | 126 | 0.484 (126) |
| Search relaunch | 112 | 0.464 (112) |
| Search rewrite | 126 | 0.492 (126) |
| Signup redesign | 56 | 0.500 (56) |

### staleContainer

| Value | Questions | product |
| --- | --- | --- |
| false | 119 | 0.244 (119) |
| true | 113 | 0.133 (113) |
| none | 1448 | 0.602 (1448) |

### newestShown

| Value | Questions | product |
| --- | --- | --- |
| no | 516 | 0.163 (516) |
| yes | 1044 | 0.681 (1044) |
| none | 120 | 1.000 (120) |

## Accuracy against time

One point a version: the median time of its answers on a log scale, against its accuracy on the primary questions questions. `analysis-old.chart.tex` is a pgfplots picture to \input in a document that loads pgfplots, and `analysis-old.chart.csv` holds its points.

| Version | Median ms | Accuracy | 95% interval | Answers |
| --- | --- | --- | --- | --- |
| product | 1657 | 0.351 | [0.317, 0.387] | 720 |

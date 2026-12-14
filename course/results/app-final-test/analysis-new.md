# Analysis of new.jsonl

1680 answers from 20 workspaces to 1680 questions (changed 800, history 460, unchanged 300, unanswerable 120), by product. The grade of the AI grader (claude-sonnet-5-5) decides, and the rule's stands beside it. 720 questions are labelled primary.

## Accuracy by the AI grader

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| product | 0.904 [0.889, 0.917] (1680) | 0.916 [0.895, 0.934] (800) | 0.833 [0.796, 0.864] (460) | 0.943 [0.911, 0.964] (300) | 1.000 [0.969, 1.000] (120) | 0.908 [0.885, 0.927] (720) |

## Accuracy by the rule

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| product | 0.943 [0.931, 0.953] (1680) | 0.944 [0.926, 0.958] (800) | 0.893 [0.862, 0.918] (460) | 0.993 [0.976, 0.998] (300) | 1.000 [0.969, 1.000] (120) | 0.938 [0.917, 0.953] (720) |

The AI grader and the rule disagree on 65 answers, each listed in `analysis-new.disagreements.jsonl`.

## Outcomes

An answer the AI grader calls correct is correct. One it calls incorrect takes the rule's kind of error: outdated (a replaced value given as current), not recorded, made up (an answer where nothing is recorded) or failed, and wrong otherwise.

| Version | Answers | correct | outdated | wrong | not recorded | made up | failed | Outdated share | Outdated share of changed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| product | 1680 | 1519 | 40 | 113 | 8 | 0 | 0 | 0.024 | 0.050 (800) |

## Paired comparisons

By the AI grader's grade, over the questions both versions answered. The interval is of a paired bootstrap that draws whole workspaces again, 10000 times under the seed 20261207. Holm's correction is applied across the deciding comparisons alone; the others are exploratory.

| Comparison | Questions | Pairs | First only | Second only | Difference | 95% interval | McNemar p | Holm p | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

## Time and cost

The time is of the search and the answer together, over the answers that did not fail; tokens are over every answer, and dollars over those that have a cost.

| Version | Answers | Median ms | 95th percentile ms | Mean input tokens | Mean output tokens | Dollars an answer | Dollars |
| --- | --- | --- | --- | --- | --- | --- | --- |
| product | 1680 | 1765 | 2448 | 11712.0 | 72.7 | 0.011108 | 18.5394 |

## Citations

Precision and recall against each question's gold evidence, an answer that cites nothing having no precision; and the answers to changed questions that cite a source of a replaced value and none of the answer as it stands.

| Version | Precision | Recall | Cite only outdated |
| --- | --- | --- | --- |
| product | 0.342 (1552) | 0.870 (1560) | 39 of 800 |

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
| incorrect | 161 | 0 | - | 0 | 0 | 0 | 0 | - | - |
| disputed | 0 | 0 | - | 0 | 0 | 0 | 0 | - | - |
| settled | 1519 | 0 | - | 0 | 0 | 0 | 0 | - | - |

## The draw for grading by hand

200 answers asked for, drawn by stratum under the seed 20261207 and mixed, listed in `analysis-new.hand-draw.jsonl` for `pnpm eval hand-grade <answers file> --workspace <dir> ... --drawn analysis-new.hand-draw.jsonl`, which shows nothing of an answer's version or stratum. The weight is how many answers each drawn answer stands for.

| Stratum | Meaning | Share | Answers | Drawn | Weight |
| --- | --- | --- | --- | --- | --- |
| incorrect | the AI grader called the answer incorrect | 0.40 | 161 | 115 | 1.400 |
| disputed | the AI grader called the answer correct and the answer of another version to its question incorrect | 0.30 | 0 | 0 | - |
| settled | the AI grader called the answer correct and the answers of every version to its question correct | 0.30 | 1519 | 85 | 17.871 |

## Slices

Accuracy by the AI grader, with the number of answers, by each value of every label the questions carry and by whether the newest statement of the gold answer was among the excerpts shown (`none` where a slice does not apply).

### asks

| Value | Questions | product |
| --- | --- | --- |
| changed-when | 120 | 0.842 (120) |
| tracker-before | 60 | 0.983 (60) |
| tracker-now | 80 | 0.988 (80) |
| tracker-on-day | 40 | 0.750 (40) |
| tracker-unchanged | 60 | 1.000 (60) |
| unanswerable | 120 | 1.000 (120) |
| value-before | 240 | 0.804 (240) |
| value-now | 960 | 0.914 (960) |

### changes

| Value | Questions | product |
| --- | --- | --- |
| 0 | 240 | 0.929 (240) |
| 1 | 523 | 0.904 (523) |
| 2 | 372 | 0.863 (372) |
| 4 | 185 | 0.832 (185) |
| none | 360 | 0.967 (360) |

### daysSinceLastChange

| Value | Questions | product |
| --- | --- | --- |
| 4 | 27 | 0.852 (27) |
| 5 | 34 | 0.824 (34) |
| 6 | 24 | 0.833 (24) |
| 9 | 10 | 0.500 (10) |
| 10 | 39 | 0.846 (39) |
| 11 | 32 | 0.875 (32) |
| 12 | 34 | 0.941 (34) |
| 13 | 16 | 0.938 (16) |
| 16 | 13 | 0.846 (13) |
| 17 | 29 | 0.690 (29) |
| 18 | 36 | 0.861 (36) |
| 19 | 24 | 0.917 (24) |
| 20 | 15 | 1.000 (15) |
| 23 | 9 | 0.889 (9) |
| 24 | 36 | 0.944 (36) |
| 25 | 22 | 0.909 (22) |
| 26 | 35 | 0.771 (35) |
| 27 | 23 | 0.957 (23) |
| 30 | 21 | 0.762 (21) |
| 31 | 25 | 1.000 (25) |
| 32 | 49 | 0.959 (49) |
| 33 | 34 | 0.912 (34) |
| 34 | 18 | 0.889 (18) |
| 37 | 12 | 0.917 (12) |
| 38 | 49 | 0.918 (49) |
| 39 | 39 | 0.795 (39) |
| 40 | 26 | 1.000 (26) |
| 41 | 20 | 0.850 (20) |
| 44 | 10 | 0.900 (10) |
| 45 | 33 | 0.848 (33) |
| 46 | 29 | 0.862 (29) |
| 47 | 17 | 0.941 (17) |
| 48 | 18 | 0.944 (18) |
| 51 | 13 | 0.923 (13) |
| 52 | 34 | 0.882 (34) |
| 53 | 21 | 0.667 (21) |
| 54 | 30 | 0.900 (30) |
| 55 | 18 | 1.000 (18) |
| 58 | 9 | 0.667 (9) |
| 59 | 28 | 0.821 (28) |
| 60 | 19 | 0.895 (19) |
| 61 | 14 | 0.929 (14) |
| 62 | 5 | 0.800 (5) |
| 65 | 5 | 1.000 (5) |
| 66 | 4 | 1.000 (4) |
| 67 | 10 | 0.900 (10) |
| 68 | 3 | 1.000 (3) |
| 69 | 4 | 1.000 (4) |
| 72 | 1 | 1.000 (1) |
| 74 | 2 | 1.000 (2) |
| 75 | 2 | 1.000 (2) |
| none | 600 | 0.952 (600) |

### firstPlace

| Value | Questions | product |
| --- | --- | --- |
| chat | 436 | 0.876 (436) |
| document | 425 | 0.894 (425) |
| meeting | 459 | 0.891 (459) |
| none | 360 | 0.967 (360) |

### lastChangePlace

| Value | Questions | product |
| --- | --- | --- |
| chat | 357 | 0.793 (357) |
| document | 355 | 0.944 (355) |
| meeting | 368 | 0.897 (368) |
| none | 600 | 0.952 (600) |

### lastChangeWording

| Value | Questions | product |
| --- | --- | --- |
| other | 362 | 0.790 (362) |
| reference | 360 | 0.900 (360) |
| same | 358 | 0.944 (358) |
| none | 600 | 0.952 (600) |

### lookAlike

| Value | Questions | product |
| --- | --- | --- |
| echo | 242 | 0.913 (242) |
| narrower | 210 | 0.771 (210) |
| proposal | 214 | 0.939 (214) |
| none | 1014 | 0.922 (1014) |

### primary

| Value | Questions | product |
| --- | --- | --- |
| false | 960 | 0.901 (960) |
| true | 720 | 0.908 (720) |

### project

| Value | Questions | product |
| --- | --- | --- |
| Attachment store migration | 98 | 0.796 (98) |
| Build acceleration | 112 | 0.929 (112) |
| Build speed-up | 112 | 0.911 (112) |
| Database upgrade | 126 | 0.944 (126) |
| File storage move | 112 | 0.839 (112) |
| Localization rollout | 154 | 0.961 (154) |
| Metrics and logs move | 112 | 0.920 (112) |
| Multi-language launch | 56 | 0.929 (56) |
| New onboarding flow | 154 | 0.909 (154) |
| Observability migration | 70 | 0.829 (70) |
| Partner API relaunch | 56 | 0.875 (56) |
| Primary database move | 98 | 0.878 (98) |
| Public API v2 | 126 | 0.881 (126) |
| Search relaunch | 112 | 0.946 (112) |
| Search rewrite | 126 | 0.937 (126) |
| Signup redesign | 56 | 0.911 (56) |

### staleContainer

| Value | Questions | product |
| --- | --- | --- |
| false | 119 | 0.874 (119) |
| true | 113 | 0.867 (113) |
| none | 1448 | 0.910 (1448) |

### newestShown

| Value | Questions | product |
| --- | --- | --- |
| no | 516 | 0.837 (516) |
| yes | 1044 | 0.926 (1044) |
| none | 120 | 1.000 (120) |

## Accuracy against time

One point a version: the median time of its answers on a log scale, against its accuracy on the primary questions questions. `analysis-new.chart.tex` is a pgfplots picture to \input in a document that loads pgfplots, and `analysis-new.chart.csv` holds its points.

| Version | Median ms | Accuracy | 95% interval | Answers |
| --- | --- | --- | --- | --- |
| product | 1765 | 0.908 | [0.885, 0.927] | 720 |

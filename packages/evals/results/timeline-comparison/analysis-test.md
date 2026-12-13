# Analysis of test.jsonl

36456 answers from 20 workspaces to 1680 questions (changed 800, history 460, unchanged 300, unanswerable 120), by rag-lines, rag-wide, same-layout, read-all, timeline-built, timeline-full, full-no-spoken, full-no-marks, full-no-linking, rag-small, rag-history-small, rag-lines-small, rag-wide-small, same-layout-small, read-all-small, timeline-built-small, timeline-full-small, rag-new, rag-history-new, timeline-tracker, wide-full, agent, product. The grade of the AI grader (claude-sonnet-5-5) decides, and the rule's stands beside it. 720 questions are labelled primary.

## Accuracy by the AI grader

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 0.662 [0.640, 0.685] (1680) | 0.608 [0.573, 0.641] (800) | 0.474 [0.429, 0.520] (460) | 0.963 [0.936, 0.979] (300) | 1.000 [0.969, 1.000] (120) | 0.565 [0.529, 0.601] (720) |
| rag-wide | 0.777 [0.757, 0.797] (1680) | 0.748 [0.716, 0.776] (800) | 0.646 [0.601, 0.688] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.719 [0.686, 0.751] (720) |
| same-layout | 0.720 [0.698, 0.741] (1680) | 0.659 [0.625, 0.691] (800) | 0.589 [0.544, 0.633] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.621 [0.585, 0.656] (720) |
| read-all | 0.988 [0.978, 0.994] (840) | 0.998 [0.986, 1.000] (400) | 0.970 [0.939, 0.985] (230) | 0.987 [0.953, 0.996] (150) | 1.000 [0.940, 1.000] (60) | 0.997 [0.984, 1.000] (360) |
| timeline-built | 0.635 [0.611, 0.657] (1680) | 0.569 [0.534, 0.603] (800) | 0.437 [0.392, 0.483] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.521 [0.484, 0.557] (720) |
| timeline-full | 0.654 [0.631, 0.677] (1680) | 0.585 [0.551, 0.619] (800) | 0.489 [0.444, 0.535] (460) | 0.953 [0.923, 0.972] (300) | 1.000 [0.969, 1.000] (120) | 0.539 [0.502, 0.575] (720) |
| full-no-spoken | 0.645 [0.622, 0.668] (1680) | 0.588 [0.553, 0.621] (800) | 0.448 [0.403, 0.494] (460) | 0.960 [0.931, 0.977] (300) | 1.000 [0.969, 1.000] (120) | 0.543 [0.507, 0.579] (720) |
| full-no-marks | 0.653 [0.630, 0.675] (1680) | 0.586 [0.552, 0.620] (800) | 0.487 [0.442, 0.533] (460) | 0.947 [0.915, 0.967] (300) | 1.000 [0.969, 1.000] (120) | 0.542 [0.505, 0.578] (720) |
| full-no-linking | 0.633 [0.609, 0.655] (1680) | 0.568 [0.533, 0.601] (800) | 0.437 [0.392, 0.483] (460) | 0.960 [0.931, 0.977] (300) | 1.000 [0.969, 1.000] (120) | 0.519 [0.483, 0.556] (720) |
| rag-small | 0.582 [0.558, 0.606] (1680) | 0.541 [0.507, 0.576] (800) | 0.296 [0.256, 0.339] (460) | 0.963 [0.936, 0.979] (300) | 1.000 [0.969, 1.000] (120) | 0.494 [0.458, 0.531] (720) |
| rag-history-small | 0.614 [0.590, 0.637] (1680) | 0.539 [0.504, 0.573] (800) | 0.413 [0.369, 0.459] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.489 [0.453, 0.525] (720) |
| rag-lines-small | 0.631 [0.608, 0.654] (1680) | 0.554 [0.519, 0.588] (800) | 0.450 [0.405, 0.496] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.507 [0.470, 0.543] (720) |
| rag-wide-small | 0.716 [0.694, 0.737] (1680) | 0.650 [0.616, 0.682] (800) | 0.591 [0.546, 0.635] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.613 [0.576, 0.647] (720) |
| same-layout-small | 0.688 [0.665, 0.709] (1680) | 0.609 [0.574, 0.642] (800) | 0.559 [0.513, 0.603] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.565 [0.529, 0.601] (720) |
| read-all-small | 0.768 [0.747, 0.787] (1680) | 0.746 [0.715, 0.775] (800) | 0.637 [0.592, 0.680] (460) | 0.933 [0.899, 0.956] (300) | 1.000 [0.969, 1.000] (120) | 0.728 [0.694, 0.759] (720) |
| timeline-built-small | 0.615 [0.591, 0.638] (1680) | 0.524 [0.489, 0.558] (800) | 0.441 [0.397, 0.487] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.471 [0.435, 0.507] (720) |
| timeline-full-small | 0.629 [0.605, 0.651] (1680) | 0.555 [0.520, 0.589] (800) | 0.450 [0.405, 0.496] (460) | 0.950 [0.919, 0.969] (300) | 1.000 [0.969, 1.000] (120) | 0.506 [0.469, 0.542] (720) |
| rag-new | 0.601 [0.578, 0.624] (1680) | 0.568 [0.533, 0.601] (800) | 0.317 [0.277, 0.361] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.526 [0.490, 0.563] (720) |
| rag-history-new | 0.630 [0.607, 0.653] (1680) | 0.570 [0.535, 0.604] (800) | 0.420 [0.375, 0.465] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.524 [0.487, 0.560] (720) |
| timeline-tracker | 0.630 [0.606, 0.653] (1680) | 0.571 [0.537, 0.605] (800) | 0.417 [0.373, 0.463] (460) | 0.963 [0.936, 0.979] (300) | 1.000 [0.969, 1.000] (120) | 0.524 [0.487, 0.560] (720) |
| wide-full | 0.773 [0.752, 0.792] (1680) | 0.729 [0.697, 0.758] (800) | 0.665 [0.621, 0.707] (460) | 0.963 [0.936, 0.979] (300) | 1.000 [0.969, 1.000] (120) | 0.699 [0.664, 0.731] (720) |
| agent | 0.708 [0.658, 0.754] (336) | 0.625 [0.548, 0.696] (160) | 0.609 [0.507, 0.702] (92) | 0.967 [0.886, 0.991] (60) | 1.000 [0.862, 1.000] (24) | 0.583 [0.502, 0.661] (144) |
| product | 0.556 [0.532, 0.580] (1680) | 0.431 [0.397, 0.466] (800) | 0.435 [0.390, 0.480] (460) | 0.897 [0.857, 0.926] (300) | 1.000 [0.969, 1.000] (120) | 0.371 [0.336, 0.407] (720) |

## Accuracy by the rule

| Version | all | changed | history | unchanged | unanswerable | primary |
| --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 0.665 [0.643, 0.688] (1680) | 0.610 [0.576, 0.643] (800) | 0.476 [0.431, 0.522] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.568 [0.532, 0.604] (720) |
| rag-wide | 0.783 [0.762, 0.802] (1680) | 0.755 [0.724, 0.784] (800) | 0.646 [0.601, 0.688] (460) | 0.980 [0.957, 0.991] (300) | 1.000 [0.969, 1.000] (120) | 0.728 [0.694, 0.759] (720) |
| same-layout | 0.724 [0.702, 0.745] (1680) | 0.662 [0.629, 0.694] (800) | 0.589 [0.544, 0.633] (460) | 0.983 [0.962, 0.993] (300) | 1.000 [0.969, 1.000] (120) | 0.625 [0.589, 0.660] (720) |
| read-all | 0.987 [0.977, 0.993] (840) | 0.993 [0.978, 0.997] (400) | 0.970 [0.939, 0.985] (230) | 0.993 [0.963, 0.999] (150) | 1.000 [0.940, 1.000] (60) | 0.992 [0.976, 0.997] (360) |
| timeline-built | 0.636 [0.612, 0.658] (1680) | 0.569 [0.534, 0.603] (800) | 0.437 [0.392, 0.483] (460) | 0.973 [0.948, 0.986] (300) | 1.000 [0.969, 1.000] (120) | 0.521 [0.484, 0.557] (720) |
| timeline-full | 0.656 [0.633, 0.678] (1680) | 0.586 [0.552, 0.620] (800) | 0.489 [0.444, 0.535] (460) | 0.960 [0.931, 0.977] (300) | 1.000 [0.969, 1.000] (120) | 0.540 [0.504, 0.576] (720) |
| full-no-spoken | 0.646 [0.623, 0.669] (1680) | 0.588 [0.553, 0.621] (800) | 0.450 [0.405, 0.496] (460) | 0.963 [0.936, 0.979] (300) | 1.000 [0.969, 1.000] (120) | 0.543 [0.507, 0.579] (720) |
| full-no-marks | 0.657 [0.634, 0.679] (1680) | 0.589 [0.554, 0.622] (800) | 0.487 [0.442, 0.533] (460) | 0.960 [0.931, 0.977] (300) | 1.000 [0.969, 1.000] (120) | 0.544 [0.508, 0.580] (720) |
| full-no-linking | 0.634 [0.611, 0.657] (1680) | 0.568 [0.533, 0.601] (800) | 0.437 [0.392, 0.483] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.519 [0.483, 0.556] (720) |
| rag-small | 0.580 [0.557, 0.604] (1680) | 0.542 [0.508, 0.577] (800) | 0.287 [0.248, 0.330] (460) | 0.963 [0.936, 0.979] (300) | 1.000 [0.969, 1.000] (120) | 0.496 [0.459, 0.532] (720) |
| rag-history-small | 0.614 [0.591, 0.637] (1680) | 0.540 [0.505, 0.574] (800) | 0.413 [0.369, 0.459] (460) | 0.967 [0.940, 0.982] (300) | 1.000 [0.969, 1.000] (120) | 0.490 [0.454, 0.527] (720) |
| rag-lines-small | 0.633 [0.610, 0.656] (1680) | 0.556 [0.522, 0.590] (800) | 0.452 [0.407, 0.498] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.510 [0.473, 0.546] (720) |
| rag-wide-small | 0.720 [0.698, 0.741] (1680) | 0.654 [0.620, 0.686] (800) | 0.593 [0.548, 0.637] (460) | 0.977 [0.953, 0.989] (300) | 1.000 [0.969, 1.000] (120) | 0.617 [0.581, 0.651] (720) |
| same-layout-small | 0.689 [0.666, 0.710] (1680) | 0.610 [0.576, 0.643] (800) | 0.561 [0.515, 0.606] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.567 [0.530, 0.602] (720) |
| read-all-small | 0.770 [0.749, 0.789] (1680) | 0.748 [0.716, 0.776] (800) | 0.637 [0.592, 0.680] (460) | 0.940 [0.907, 0.962] (300) | 1.000 [0.969, 1.000] (120) | 0.729 [0.696, 0.760] (720) |
| timeline-built-small | 0.615 [0.592, 0.638] (1680) | 0.524 [0.489, 0.558] (800) | 0.443 [0.399, 0.489] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.471 [0.435, 0.507] (720) |
| timeline-full-small | 0.629 [0.606, 0.652] (1680) | 0.555 [0.520, 0.589] (800) | 0.452 [0.407, 0.498] (460) | 0.950 [0.919, 0.969] (300) | 1.000 [0.969, 1.000] (120) | 0.506 [0.469, 0.542] (720) |
| rag-new | 0.601 [0.577, 0.624] (1680) | 0.568 [0.533, 0.601] (800) | 0.313 [0.272, 0.357] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.526 [0.490, 0.563] (720) |
| rag-history-new | 0.631 [0.608, 0.654] (1680) | 0.570 [0.535, 0.604] (800) | 0.420 [0.375, 0.465] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.524 [0.487, 0.560] (720) |
| timeline-tracker | 0.631 [0.608, 0.654] (1680) | 0.571 [0.537, 0.605] (800) | 0.417 [0.373, 0.463] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.524 [0.487, 0.560] (720) |
| wide-full | 0.776 [0.755, 0.795] (1680) | 0.733 [0.701, 0.762] (800) | 0.665 [0.621, 0.707] (460) | 0.970 [0.944, 0.984] (300) | 1.000 [0.969, 1.000] (120) | 0.703 [0.668, 0.735] (720) |
| agent | 0.747 [0.698, 0.791] (336) | 0.675 [0.599, 0.743] (160) | 0.663 [0.562, 0.751] (92) | 0.967 [0.886, 0.991] (60) | 1.000 [0.862, 1.000] (24) | 0.639 [0.558, 0.713] (144) |
| product | 0.652 [0.629, 0.674] (1680) | 0.585 [0.551, 0.619] (800) | 0.504 [0.459, 0.550] (460) | 0.917 [0.880, 0.943] (300) | 1.000 [0.969, 1.000] (120) | 0.539 [0.502, 0.575] (720) |

The AI grader and the rule disagree on 261 answers, each listed in `analysis-test.disagreements.jsonl`.

## Outcomes

An answer the AI grader calls correct is correct. One it calls incorrect takes the rule's kind of error: outdated (a replaced value given as current), not recorded, made up (an answer where nothing is recorded) or failed, and wrong otherwise.

| Version | Answers | correct | outdated | wrong | not recorded | made up | failed | Outdated share | Outdated share of changed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 1680 | 1113 | 302 | 88 | 177 | 0 | 0 | 0.180 | 0.378 (800) |
| rag-wide | 1680 | 1306 | 191 | 111 | 72 | 0 | 0 | 0.114 | 0.239 (800) |
| same-layout | 1680 | 1209 | 261 | 124 | 86 | 0 | 0 | 0.155 | 0.326 (800) |
| read-all | 840 | 830 | 0 | 10 | 0 | 0 | 0 | 0.000 | 0.000 (400) |
| timeline-built | 1680 | 1066 | 336 | 99 | 179 | 0 | 0 | 0.200 | 0.420 (800) |
| timeline-full | 1680 | 1099 | 314 | 109 | 158 | 0 | 0 | 0.187 | 0.393 (800) |
| full-no-spoken | 1680 | 1084 | 313 | 110 | 173 | 0 | 0 | 0.186 | 0.391 (800) |
| full-no-marks | 1680 | 1097 | 313 | 112 | 158 | 0 | 0 | 0.186 | 0.391 (800) |
| full-no-linking | 1680 | 1063 | 337 | 101 | 179 | 0 | 0 | 0.201 | 0.421 (800) |
| rag-small | 1680 | 978 | 347 | 128 | 227 | 0 | 0 | 0.207 | 0.434 (800) |
| rag-history-small | 1680 | 1031 | 350 | 114 | 185 | 0 | 0 | 0.208 | 0.438 (800) |
| rag-lines-small | 1680 | 1060 | 338 | 111 | 171 | 0 | 0 | 0.201 | 0.422 (800) |
| rag-wide-small | 1680 | 1203 | 263 | 136 | 78 | 0 | 0 | 0.157 | 0.329 (800) |
| same-layout-small | 1680 | 1155 | 297 | 128 | 100 | 0 | 0 | 0.177 | 0.371 (800) |
| read-all-small | 1680 | 1290 | 186 | 144 | 60 | 0 | 0 | 0.111 | 0.233 (800) |
| timeline-built-small | 1680 | 1033 | 364 | 107 | 176 | 0 | 0 | 0.217 | 0.455 (800) |
| timeline-full-small | 1680 | 1056 | 334 | 121 | 169 | 0 | 0 | 0.199 | 0.417 (800) |
| rag-new | 1680 | 1010 | 335 | 102 | 233 | 0 | 0 | 0.199 | 0.419 (800) |
| rag-history-new | 1680 | 1059 | 333 | 94 | 194 | 0 | 0 | 0.198 | 0.416 (800) |
| timeline-tracker | 1680 | 1058 | 333 | 97 | 192 | 0 | 0 | 0.198 | 0.416 (800) |
| wide-full | 1680 | 1298 | 203 | 116 | 63 | 0 | 0 | 0.121 | 0.254 (800) |
| agent | 336 | 238 | 50 | 31 | 17 | 0 | 0 | 0.149 | 0.313 (160) |
| product | 1680 | 934 | 268 | 242 | 236 | 0 | 0 | 0.160 | 0.335 (800) |

## Paired comparisons

By the AI grader's grade, over the questions both versions answered. The interval is of a paired bootstrap that draws whole workspaces again, 10000 times under the seed 20261207. Holm's correction is applied across the deciding comparisons alone; the others are exploratory.

| Comparison | Questions | Pairs | First only | Second only | Difference | 95% interval | McNemar p | Holm p | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| timeline-full vs rag-wide | kind!=changed, kind!=history | 420 | 3 | 8 | -0.012 | [-0.031, 0.007] | 0.2266 | - | exploratory |
| wide-full vs rag-wide | kind!=changed, kind!=history | 420 | 1 | 3 | -0.005 | [-0.017, 0.005] | 0.6250 | - | exploratory |
| rag-lines vs rag-wide | primary, staleContainer=true | 80 | 0 | 18 | -0.225 | [-0.325, -0.125] | 7.63e-6 | - | exploratory |
| rag-lines vs rag-wide | primary, staleContainer=false | 80 | 2 | 21 | -0.237 | [-0.350, -0.125] | 6.60e-5 | - | exploratory |
| rag-lines vs rag-wide | primary, lookAlike=echo | 160 | 0 | 25 | -0.156 | [-0.219, -0.106] | 5.96e-8 | - | exploratory |
| rag-lines vs rag-wide | primary, lookAlike=proposal | 100 | 0 | 20 | -0.200 | [-0.270, -0.130] | 1.91e-6 | - | exploratory |
| rag-lines vs rag-wide | primary, lookAlike=narrower | 100 | 7 | 13 | -0.060 | [-0.140, 0.020] | 0.2632 | - | exploratory |
| rag-lines vs rag-wide | primary, lookAlike=none | 360 | 2 | 62 | -0.167 | [-0.206, -0.131] | 2.26e-16 | - | exploratory |
| rag-lines vs rag-wide | primary, lookAlike!=none | 360 | 7 | 58 | -0.142 | [-0.186, -0.097] | 4.27e-11 | - | exploratory |
| rag-lines vs rag-wide | primary, lastChangeWording=same | 240 | 5 | 12 | -0.029 | [-0.058, 0.004] | 0.1435 | - | exploratory |
| rag-lines vs rag-wide | primary, lastChangeWording=other | 240 | 1 | 21 | -0.083 | [-0.125, -0.046] | 1.10e-5 | - | exploratory |
| rag-lines vs rag-wide | primary, lastChangeWording=reference | 240 | 3 | 87 | -0.350 | [-0.417, -0.283] | 1.96e-22 | - | exploratory |
| rag-lines vs rag-wide | primary, lastChangePlace=chat | 240 | 2 | 44 | -0.175 | [-0.221, -0.129] | 3.08e-11 | - | exploratory |
| rag-lines vs rag-wide | primary, lastChangePlace=meeting | 240 | 1 | 74 | -0.304 | [-0.379, -0.225] | 4.02e-21 | - | exploratory |
| rag-lines vs rag-wide | primary, lastChangePlace=document | 240 | 6 | 2 | 0.017 | [-0.008, 0.046] | 0.2891 | - | exploratory |
| rag-lines vs rag-wide | primary, changes=1 | 360 | 6 | 52 | -0.128 | [-0.156, -0.100] | 3.16e-10 | - | exploratory |
| rag-lines vs rag-wide | primary, changes=2 | 240 | 2 | 47 | -0.188 | [-0.250, -0.129] | 4.36e-12 | - | exploratory |
| rag-lines vs rag-wide | primary, changes=4 | 120 | 1 | 21 | -0.167 | [-0.242, -0.100] | 1.10e-5 | - | exploratory |
| rag-lines vs rag-wide | primary, newestShown=yes | 413 | 9 | 3 | 0.015 | [-0.002, 0.033] | 0.1460 | - | exploratory |
| rag-lines vs rag-wide | primary, newestShown=no | 307 | 0 | 117 | -0.381 | [-0.438, -0.322] | 1.20e-35 | - | exploratory |
| same-layout vs rag-wide | primary, staleContainer=true | 80 | 1 | 15 | -0.175 | [-0.287, -0.075] | 5.19e-4 | - | exploratory |
| same-layout vs rag-wide | primary, staleContainer=false | 80 | 2 | 12 | -0.125 | [-0.225, -0.037] | 0.0129 | - | exploratory |
| same-layout vs rag-wide | primary, lookAlike=echo | 160 | 0 | 15 | -0.094 | [-0.131, -0.056] | 6.10e-5 | - | exploratory |
| same-layout vs rag-wide | primary, lookAlike=proposal | 100 | 0 | 14 | -0.140 | [-0.210, -0.070] | 1.22e-4 | - | exploratory |
| same-layout vs rag-wide | primary, lookAlike=narrower | 100 | 6 | 7 | -0.010 | [-0.090, 0.060] | 1.0000 | - | exploratory |
| same-layout vs rag-wide | primary, lookAlike=none | 360 | 3 | 44 | -0.114 | [-0.153, -0.078] | 2.46e-10 | - | exploratory |
| same-layout vs rag-wide | primary, lookAlike!=none | 360 | 6 | 36 | -0.083 | [-0.119, -0.050] | 2.83e-6 | - | exploratory |
| same-layout vs rag-wide | primary, lastChangeWording=same | 240 | 4 | 1 | 0.013 | [-0.008, 0.033] | 0.3750 | - | exploratory |
| same-layout vs rag-wide | primary, lastChangeWording=other | 240 | 1 | 17 | -0.067 | [-0.096, -0.037] | 1.45e-4 | - | exploratory |
| same-layout vs rag-wide | primary, lastChangeWording=reference | 240 | 4 | 62 | -0.242 | [-0.304, -0.179] | 2.08e-14 | - | exploratory |
| same-layout vs rag-wide | primary, lastChangePlace=chat | 240 | 2 | 29 | -0.113 | [-0.158, -0.071] | 4.63e-7 | - | exploratory |
| same-layout vs rag-wide | primary, lastChangePlace=meeting | 240 | 2 | 47 | -0.188 | [-0.254, -0.129] | 4.36e-12 | - | exploratory |
| same-layout vs rag-wide | primary, lastChangePlace=document | 240 | 5 | 4 | 0.004 | [-0.017, 0.029] | 1.0000 | - | exploratory |
| same-layout vs rag-wide | primary, changes=1 | 360 | 4 | 35 | -0.086 | [-0.111, -0.061] | 3.35e-7 | - | exploratory |
| same-layout vs rag-wide | primary, changes=2 | 240 | 3 | 32 | -0.121 | [-0.158, -0.083] | 4.18e-7 | - | exploratory |
| same-layout vs rag-wide | primary, changes=4 | 120 | 2 | 13 | -0.092 | [-0.158, -0.033] | 0.0074 | - | exploratory |
| same-layout vs rag-wide | primary, newestShown=yes | 413 | 9 | 5 | 0.010 | [-0.005, 0.026] | 0.4240 | - | exploratory |
| same-layout vs rag-wide | primary, newestShown=no | 307 | 0 | 75 | -0.244 | [-0.290, -0.199] | 5.29e-23 | - | exploratory |
| timeline-built vs rag-wide | primary, staleContainer=true | 80 | 0 | 45 | -0.563 | [-0.662, -0.463] | 5.68e-14 | - | exploratory |
| timeline-built vs rag-wide | primary, staleContainer=false | 80 | 2 | 21 | -0.237 | [-0.350, -0.125] | 6.60e-5 | - | exploratory |
| timeline-built vs rag-wide | primary, lookAlike=echo | 160 | 0 | 32 | -0.200 | [-0.269, -0.138] | 4.66e-10 | - | exploratory |
| timeline-built vs rag-wide | primary, lookAlike=proposal | 100 | 0 | 22 | -0.220 | [-0.300, -0.150] | 4.77e-7 | - | exploratory |
| timeline-built vs rag-wide | primary, lookAlike=narrower | 100 | 8 | 19 | -0.110 | [-0.200, -0.030] | 0.0522 | - | exploratory |
| timeline-built vs rag-wide | primary, lookAlike=none | 360 | 1 | 79 | -0.217 | [-0.258, -0.178] | 1.34e-22 | - | exploratory |
| timeline-built vs rag-wide | primary, lookAlike!=none | 360 | 8 | 73 | -0.181 | [-0.231, -0.133] | 2.98e-14 | - | exploratory |
| timeline-built vs rag-wide | primary, lastChangeWording=same | 240 | 6 | 24 | -0.075 | [-0.108, -0.042] | 0.0014 | - | exploratory |
| timeline-built vs rag-wide | primary, lastChangeWording=other | 240 | 1 | 26 | -0.104 | [-0.150, -0.063] | 4.17e-7 | - | exploratory |
| timeline-built vs rag-wide | primary, lastChangeWording=reference | 240 | 2 | 102 | -0.417 | [-0.479, -0.350] | 5.38e-28 | - | exploratory |
| timeline-built vs rag-wide | primary, lastChangePlace=chat | 240 | 1 | 58 | -0.237 | [-0.283, -0.192] | 2.08e-16 | - | exploratory |
| timeline-built vs rag-wide | primary, lastChangePlace=meeting | 240 | 1 | 87 | -0.358 | [-0.425, -0.287] | 5.75e-25 | - | exploratory |
| timeline-built vs rag-wide | primary, lastChangePlace=document | 240 | 7 | 7 | 0.000 | [-0.025, 0.029] | 1.0000 | - | exploratory |
| timeline-built vs rag-wide | primary, changes=1 | 360 | 5 | 69 | -0.178 | [-0.208, -0.147] | 1.83e-15 | - | exploratory |
| timeline-built vs rag-wide | primary, changes=2 | 240 | 2 | 58 | -0.233 | [-0.304, -0.171] | 3.18e-15 | - | exploratory |
| timeline-built vs rag-wide | primary, changes=4 | 120 | 2 | 25 | -0.192 | [-0.258, -0.125] | 5.65e-6 | - | exploratory |
| timeline-built vs rag-wide | primary, newestShown=yes | 413 | 9 | 35 | -0.063 | [-0.091, -0.034] | 1.06e-4 | - | exploratory |
| timeline-built vs rag-wide | primary, newestShown=no | 307 | 0 | 117 | -0.381 | [-0.438, -0.322] | 1.20e-35 | - | exploratory |
| timeline-full vs rag-wide | primary, staleContainer=true | 80 | 3 | 37 | -0.425 | [-0.563, -0.300] | 1.95e-8 | 7.79e-8 | deciding |
| timeline-full vs rag-wide | primary, staleContainer=false | 80 | 2 | 22 | -0.250 | [-0.350, -0.150] | 3.59e-5 | - | exploratory |
| timeline-full vs rag-wide | primary, lookAlike=echo | 160 | 6 | 36 | -0.188 | [-0.287, -0.094] | 2.83e-6 | - | exploratory |
| timeline-full vs rag-wide | primary, lookAlike=proposal | 100 | 4 | 20 | -0.160 | [-0.240, -0.080] | 0.0015 | - | exploratory |
| timeline-full vs rag-wide | primary, lookAlike=narrower | 100 | 11 | 24 | -0.130 | [-0.230, -0.030] | 0.0410 | - | exploratory |
| timeline-full vs rag-wide | primary, lookAlike=none | 360 | 8 | 79 | -0.197 | [-0.250, -0.144] | 8.38e-16 | - | exploratory |
| timeline-full vs rag-wide | primary, lookAlike!=none | 360 | 21 | 80 | -0.164 | [-0.233, -0.094] | 2.73e-9 | 1.36e-8 | deciding |
| timeline-full vs rag-wide | primary, lastChangeWording=same | 240 | 5 | 41 | -0.150 | [-0.196, -0.108] | 4.41e-8 | - | exploratory |
| timeline-full vs rag-wide | primary, lastChangeWording=other | 240 | 9 | 33 | -0.100 | [-0.158, -0.042] | 2.72e-4 | - | exploratory |
| timeline-full vs rag-wide | primary, lastChangeWording=reference | 240 | 15 | 85 | -0.292 | [-0.388, -0.196] | 4.83e-13 | - | exploratory |
| timeline-full vs rag-wide | primary, lastChangePlace=chat | 240 | 12 | 55 | -0.179 | [-0.246, -0.108] | 1.03e-7 | - | exploratory |
| timeline-full vs rag-wide | primary, lastChangePlace=meeting | 240 | 12 | 74 | -0.258 | [-0.338, -0.179] | 4.69e-12 | - | exploratory |
| timeline-full vs rag-wide | primary, lastChangePlace=document | 240 | 5 | 30 | -0.104 | [-0.146, -0.067] | 2.24e-5 | - | exploratory |
| timeline-full vs rag-wide | primary, changes=1 | 360 | 13 | 74 | -0.169 | [-0.206, -0.133] | 1.59e-11 | - | exploratory |
| timeline-full vs rag-wide | primary, changes=2 | 240 | 9 | 60 | -0.212 | [-0.292, -0.138] | 2.24e-10 | - | exploratory |
| timeline-full vs rag-wide | primary, changes=4 | 120 | 7 | 25 | -0.150 | [-0.225, -0.067] | 0.0021 | - | exploratory |
| timeline-full vs rag-wide | primary, newestShown=yes | 413 | 8 | 66 | -0.140 | [-0.185, -0.101] | 1.81e-12 | - | exploratory |
| timeline-full vs rag-wide | primary, newestShown=no | 307 | 21 | 93 | -0.235 | [-0.310, -0.153] | 5.31e-12 | 3.19e-11 | deciding |
| wide-full vs rag-wide | primary, staleContainer=true | 80 | 4 | 1 | 0.037 | [-0.013, 0.087] | 0.3750 | - | exploratory |
| wide-full vs rag-wide | primary, staleContainer=false | 80 | 0 | 4 | -0.050 | [-0.100, -0.013] | 0.1250 | - | exploratory |
| wide-full vs rag-wide | primary, lookAlike=echo | 160 | 7 | 11 | -0.025 | [-0.075, 0.025] | 0.4807 | - | exploratory |
| wide-full vs rag-wide | primary, lookAlike=proposal | 100 | 4 | 3 | 0.010 | [-0.050, 0.070] | 1.0000 | - | exploratory |
| wide-full vs rag-wide | primary, lookAlike=narrower | 100 | 9 | 7 | 0.020 | [-0.050, 0.090] | 0.8036 | - | exploratory |
| wide-full vs rag-wide | primary, lookAlike=none | 360 | 8 | 22 | -0.039 | [-0.067, -0.011] | 0.0161 | - | exploratory |
| wide-full vs rag-wide | primary, lookAlike!=none | 360 | 20 | 21 | -0.003 | [-0.033, 0.028] | 1.0000 | - | exploratory |
| wide-full vs rag-wide | primary, lastChangeWording=same | 240 | 3 | 23 | -0.083 | [-0.117, -0.054] | 8.80e-5 | - | exploratory |
| wide-full vs rag-wide | primary, lastChangeWording=other | 240 | 11 | 14 | -0.013 | [-0.050, 0.025] | 0.6900 | - | exploratory |
| wide-full vs rag-wide | primary, lastChangeWording=reference | 240 | 14 | 6 | 0.033 | [-0.004, 0.075] | 0.1153 | - | exploratory |
| wide-full vs rag-wide | primary, lastChangePlace=chat | 240 | 12 | 7 | 0.021 | [-0.021, 0.058] | 0.3593 | - | exploratory |
| wide-full vs rag-wide | primary, lastChangePlace=meeting | 240 | 13 | 10 | 0.013 | [-0.017, 0.042] | 0.6776 | - | exploratory |
| wide-full vs rag-wide | primary, lastChangePlace=document | 240 | 3 | 26 | -0.096 | [-0.129, -0.063] | 1.52e-5 | - | exploratory |
| wide-full vs rag-wide | primary, changes=1 | 360 | 12 | 17 | -0.014 | [-0.033, 0.008] | 0.4583 | - | exploratory |
| wide-full vs rag-wide | primary, changes=2 | 240 | 9 | 16 | -0.029 | [-0.063, 0.008] | 0.2295 | - | exploratory |
| wide-full vs rag-wide | primary, changes=4 | 120 | 7 | 10 | -0.025 | [-0.100, 0.050] | 0.6291 | - | exploratory |
| wide-full vs rag-wide | primary, newestShown=yes | 413 | 4 | 37 | -0.080 | [-0.107, -0.055] | 1.03e-7 | - | exploratory |
| wide-full vs rag-wide | primary, newestShown=no | 307 | 24 | 6 | 0.059 | [0.016, 0.103] | 0.0014 | 0.0029 | deciding |
| full-no-spoken vs timeline-full | primary | 720 | 36 | 33 | 0.004 | [-0.018, 0.028] | 0.8099 | - | exploratory |
| full-no-spoken vs timeline-full | primary, staleContainer=true | 80 | 0 | 8 | -0.100 | [-0.150, -0.050] | 0.0078 | - | exploratory |
| full-no-spoken vs timeline-full | primary, lookAlike!=none | 360 | 18 | 15 | 0.008 | [-0.019, 0.033] | 0.7283 | - | exploratory |
| full-no-spoken vs timeline-full | primary, newestShown=no | 307 | 0 | 26 | -0.085 | [-0.114, -0.056] | 2.98e-8 | - | exploratory |
| full-no-linking vs timeline-full | primary | 720 | 41 | 55 | -0.019 | [-0.051, 0.014] | 0.1843 | - | exploratory |
| full-no-linking vs timeline-full | primary, staleContainer=true | 80 | 1 | 10 | -0.113 | [-0.188, -0.037] | 0.0117 | - | exploratory |
| full-no-linking vs timeline-full | primary, lookAlike!=none | 360 | 22 | 29 | -0.019 | [-0.067, 0.028] | 0.4011 | - | exploratory |
| full-no-linking vs timeline-full | primary, newestShown=no | 307 | 0 | 44 | -0.143 | [-0.185, -0.102] | 1.14e-13 | - | exploratory |
| full-no-marks vs timeline-full | primary | 720 | 4 | 2 | 0.003 | [-0.003, 0.008] | 0.6875 | - | exploratory |
| full-no-marks vs timeline-full | primary, staleContainer=true | 80 | 1 | 0 | 0.013 | [0.000, 0.037] | 1.0000 | - | exploratory |
| full-no-marks vs timeline-full | primary, lookAlike!=none | 360 | 2 | 2 | 0.000 | [-0.011, 0.011] | 1.0000 | - | exploratory |
| full-no-marks vs timeline-full | primary, newestShown=no | 307 | 0 | 0 | 0.000 | [0.000, 0.000] | 1.0000 | - | exploratory |
| timeline-full vs rag-lines | primary | 720 | 47 | 66 | -0.026 | [-0.061, 0.006] | 0.0900 | - | exploratory |
| timeline-full vs rag-history-new | primary | 720 | 54 | 43 | 0.015 | [-0.017, 0.046] | 0.3099 | - | exploratory |
| timeline-full vs timeline-built | primary | 720 | 55 | 42 | 0.018 | [-0.013, 0.047] | 0.2229 | - | exploratory |
| timeline-built vs rag-history-new | primary | 720 | 1 | 3 | -0.003 | [-0.008, 0.003] | 0.6250 | - | exploratory |
| timeline-tracker vs rag-new | primary | 720 | 0 | 2 | -0.003 | [-0.007, 0.000] | 0.5000 | - | exploratory |
| rag-history-new vs rag-new | primary | 720 | 0 | 2 | -0.003 | [-0.007, 0.000] | 0.5000 | - | exploratory |
| rag-lines vs rag-history-new | primary | 720 | 31 | 1 | 0.042 | [0.031, 0.051] | 1.54e-8 | - | exploratory |
| rag-wide vs rag-lines | primary | 720 | 120 | 9 | 0.154 | [0.125, 0.182] | 6.50e-26 | - | exploratory |
| same-layout vs rag-lines | primary | 720 | 46 | 6 | 0.056 | [0.040, 0.071] | 1.03e-8 | - | exploratory |
| wide-full vs same-layout | primary | 720 | 103 | 47 | 0.078 | [0.051, 0.104] | 5.60e-6 | - | exploratory |
| wide-full vs timeline-full | primary | 720 | 120 | 5 | 0.160 | [0.132, 0.189] | 1.15e-29 | - | exploratory |
| read-all vs rag-wide | primary | 360 | 101 | 0 | 0.281 | [0.247, 0.314] | 7.89e-31 | - | exploratory |
| read-all vs timeline-full | primary | 360 | 164 | 0 | 0.456 | [0.406, 0.506] | 8.55e-50 | - | exploratory |
| read-all vs wide-full | primary | 360 | 106 | 0 | 0.294 | [0.261, 0.325] | 2.47e-32 | - | exploratory |
| agent vs rag-wide | primary | 144 | 9 | 28 | -0.132 | [-0.222, -0.028] | 0.0026 | - | exploratory |
| agent vs timeline-full | primary | 144 | 12 | 15 | -0.021 | [-0.028, -0.007] | 0.7011 | - | exploratory |
| agent vs wide-full | primary | 144 | 11 | 33 | -0.153 | [-0.201, -0.104] | 0.0013 | - | exploratory |
| agent vs read-all | primary | 144 | 0 | 60 | -0.417 | [-0.493, -0.354] | 1.73e-18 | - | exploratory |
| product vs rag-wide | primary | 720 | 19 | 270 | -0.349 | [-0.386, -0.313] | 5.55e-58 | - | exploratory |
| product vs timeline-full | primary | 720 | 4 | 125 | -0.168 | [-0.199, -0.138] | 3.34e-32 | - | exploratory |
| timeline-full-small vs rag-wide-small | primary | 720 | 48 | 125 | -0.107 | [-0.140, -0.074] | 4.22e-9 | - | exploratory |
| timeline-full-small vs rag-history-small | primary | 720 | 64 | 52 | 0.017 | [-0.011, 0.043] | 0.3071 | - | exploratory |
| timeline-full-small vs same-layout-small | primary | 720 | 49 | 92 | -0.060 | [-0.094, -0.026] | 3.68e-4 | - | exploratory |
| rag-wide-small vs rag-lines-small | primary | 720 | 101 | 25 | 0.106 | [0.072, 0.138] | 5.03e-12 | - | exploratory |
| read-all-small vs rag-wide-small | primary | 720 | 165 | 82 | 0.115 | [0.076, 0.154] | 1.40e-7 | - | exploratory |
| timeline-full vs rag-wide | primary, staleContainer=true, lastChangePlace=chat | 37 | 1 | 15 | -0.378 | [-0.533, -0.235] | 5.19e-4 | - | exploratory |
| timeline-full vs rag-wide | primary, staleContainer=true, lastChangePlace=meeting | 43 | 2 | 22 | -0.465 | [-0.625, -0.300] | 3.59e-5 | - | exploratory |
| timeline-full vs rag-wide | primary, staleContainer=true, lastChangePlace=document | 0 | 0 | 0 | - | - | 1.0000 | - | exploratory |
| wide-full vs rag-wide | primary, staleContainer=true, lastChangePlace=chat | 37 | 1 | 0 | 0.027 | [0.000, 0.081] | 1.0000 | - | exploratory |
| wide-full vs rag-wide | primary, staleContainer=true, lastChangePlace=meeting | 43 | 3 | 1 | 0.047 | [-0.045, 0.136] | 0.6250 | - | exploratory |
| wide-full vs rag-wide | primary, staleContainer=true, lastChangePlace=document | 0 | 0 | 0 | - | - | 1.0000 | - | exploratory |
| timeline-built vs rag-wide | primary, staleContainer=true, lastChangePlace=chat | 37 | 0 | 17 | -0.459 | [-0.606, -0.314] | 1.53e-5 | - | exploratory |
| timeline-built vs rag-wide | primary, staleContainer=true, lastChangePlace=meeting | 43 | 0 | 28 | -0.651 | [-0.780, -0.520] | 7.45e-9 | - | exploratory |
| timeline-built vs rag-wide | primary, staleContainer=true, lastChangePlace=document | 0 | 0 | 0 | - | - | 1.0000 | - | exploratory |
| same-layout vs rag-wide | primary, staleContainer=true, lastChangePlace=chat | 37 | 0 | 1 | -0.027 | [-0.081, 0.000] | 1.0000 | - | exploratory |
| same-layout vs rag-wide | primary, staleContainer=true, lastChangePlace=meeting | 43 | 1 | 14 | -0.302 | [-0.488, -0.122] | 9.77e-4 | - | exploratory |
| same-layout vs rag-wide | primary, staleContainer=true, lastChangePlace=document | 0 | 0 | 0 | - | - | 1.0000 | - | exploratory |
| rag-new vs rag-wide | primary, staleContainer=true | 80 | 0 | 46 | -0.575 | [-0.675, -0.475] | 2.84e-14 | - | exploratory |
| rag-new vs rag-wide | primary, staleContainer=false | 80 | 2 | 21 | -0.237 | [-0.350, -0.125] | 6.60e-5 | - | exploratory |
| rag-history-new vs rag-wide | primary, staleContainer=true | 80 | 0 | 46 | -0.575 | [-0.675, -0.475] | 2.84e-14 | - | exploratory |
| rag-history-new vs rag-wide | primary, staleContainer=false | 80 | 2 | 21 | -0.237 | [-0.350, -0.125] | 6.60e-5 | - | exploratory |
| timeline-full vs rag-wide | primary | 720 | 29 | 159 | -0.181 | [-0.226, -0.135] | 6.43e-23 | 4.50e-22 | deciding |
| timeline-full vs same-layout | primary | 720 | 39 | 98 | -0.082 | [-0.121, -0.043] | 4.87e-7 | 1.46e-6 | deciding |
| wide-full vs rag-wide | primary | 720 | 28 | 43 | -0.021 | [-0.044, 0.003] | 0.0959 | 0.0959 | deciding |

## Time and cost

The time is of the search and the answer together, over the answers that did not fail; tokens are over every answer, and dollars over those that have a cost.

| Version | Answers | Median ms | 95th percentile ms | Mean input tokens | Mean output tokens | Dollars an answer | Dollars |
| --- | --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 1680 | 1094 | 1339 | 1987.1 | 34.6 | 0.004320 | 7.2579 |
| rag-wide | 1680 | 1336 | 1584 | 5453.6 | 36.3 | 0.011270 | 18.9335 |
| same-layout | 1680 | 1320 | 1568 | 2308.8 | 36.2 | 0.004979 | 8.3653 |
| read-all | 840 | 1186 | 1645 | 149466.3 | 39.3 | 0.019658 | 16.5125 |
| timeline-built | 1680 | 1099 | 1319 | 2142.7 | 34.5 | 0.004630 | 7.7790 |
| timeline-full | 1680 | 1105 | 1334 | 2160.9 | 34.9 | 0.004671 | 7.8473 |
| full-no-spoken | 1680 | 1102 | 1356 | 2147.9 | 34.6 | 0.004642 | 7.7988 |
| full-no-marks | 1680 | 1110 | 1337 | 2159.1 | 34.8 | 0.004667 | 7.8399 |
| full-no-linking | 1680 | 1094 | 1323 | 2148.4 | 34.6 | 0.004643 | 7.7996 |
| rag-small | 1680 | 753 | 1018 | 1889.3 | 26.4 | 0.000202 | 0.3395 |
| rag-history-small | 1680 | 758 | 1080 | 1920.4 | 26.5 | 0.000205 | 0.3449 |
| rag-lines-small | 1680 | 760 | 1085 | 1971.1 | 26.6 | 0.000210 | 0.3535 |
| rag-wide-small | 1680 | 993 | 1284 | 5437.6 | 27.3 | 0.000557 | 0.9364 |
| same-layout-small | 1680 | 968 | 1303 | 2292.8 | 27.2 | 0.000243 | 0.4081 |
| read-all-small | 1680 | 796 | 1605 | 148923.6 | 28.1 | 0.001709 | 2.8718 |
| timeline-built-small | 1680 | 762 | 1080 | 2126.7 | 26.7 | 0.000226 | 0.3797 |
| timeline-full-small | 1680 | 763 | 1121 | 2144.9 | 26.8 | 0.000228 | 0.3829 |
| rag-new | 1680 | 1087 | 1335 | 1905.3 | 33.9 | 0.004150 | 6.9720 |
| rag-history-new | 1680 | 1091 | 1338 | 1936.4 | 34.3 | 0.004216 | 7.0825 |
| timeline-tracker | 1680 | 1100 | 1348 | 2168.6 | 34.3 | 0.004680 | 7.8621 |
| wide-full | 1680 | 1550 | 1838 | 5678.1 | 36.4 | 0.011721 | 19.6905 |
| agent | 336 | 6823 | 11151 | 15558.5 | 414.1 | 0.016325 | 5.4199 |
| product | 1680 | 1663 | 3083 | 5368.0 | 73.8 | 0.005468 | 9.1581 |

## Citations

Precision and recall against each question's gold evidence, an answer that cites nothing having no precision; and the answers to changed questions that cite a source of a replaced value and none of the answer as it stands.

| Version | Precision | Recall | Cite only outdated |
| --- | --- | --- | --- |
| rag-lines | 0.493 (1383) | 0.568 (1560) | 302 of 800 |
| rag-wide | 0.474 (1488) | 0.695 (1560) | 191 of 800 |
| same-layout | 0.463 (1474) | 0.632 (1560) | 263 of 800 |
| read-all | 0.767 (780) | 0.900 (780) | 0 of 400 |
| timeline-built | 0.475 (1381) | 0.530 (1560) | 336 of 800 |
| timeline-full | 0.461 (1402) | 0.534 (1560) | 334 of 800 |
| full-no-spoken | 0.480 (1387) | 0.537 (1560) | 313 of 800 |
| full-no-marks | 0.460 (1402) | 0.532 (1560) | 332 of 800 |
| full-no-linking | 0.472 (1381) | 0.526 (1560) | 338 of 800 |
| rag-small | 0.437 (1333) | 0.507 (1560) | 347 of 800 |
| rag-history-small | 0.463 (1375) | 0.518 (1560) | 348 of 800 |
| rag-lines-small | 0.472 (1389) | 0.534 (1560) | 336 of 800 |
| rag-wide-small | 0.458 (1482) | 0.632 (1560) | 261 of 800 |
| same-layout-small | 0.476 (1460) | 0.594 (1560) | 298 of 800 |
| read-all-small | 0.756 (1499) | 0.691 (1560) | 177 of 800 |
| timeline-built-small | 0.463 (1384) | 0.507 (1560) | 363 of 800 |
| timeline-full-small | 0.448 (1391) | 0.505 (1560) | 362 of 800 |
| rag-new | 0.439 (1327) | 0.530 (1560) | 335 of 800 |
| rag-history-new | 0.479 (1366) | 0.530 (1560) | 333 of 800 |
| timeline-tracker | 0.478 (1368) | 0.525 (1560) | 333 of 800 |
| wide-full | 0.461 (1497) | 0.668 (1560) | 216 of 800 |
| agent | 0.345 (295) | 0.670 (312) | 50 of 160 |
| product | 0.375 (1324) | 0.486 (1560) | 327 of 800 |

## The AI grader against the grades by hand

200 of the 200 grades by hand are of answers that did not fail. Weighting: post-stratified: each grade by hand stands for the answers of its stratum over the grades by hand in that stratum, so that the weighted figures estimate the agreement over every answer that did not fail; the raw figures count the grades as they are. 0 answers lie in strata no grade by hand fell in.

Counted, with the weighted estimate of the answers beside each cell:

|  | Hand: correct | Hand: incorrect |
| --- | --- | --- |
| Grader: correct | 120 (24270.0) | 0 (0.0) |
| Grader: incorrect | 1 (152.3) | 79 (12033.7) |

| Version | Graded | Both correct | Grader only | Hand only | Both incorrect | Agreement | Kappa | Weighted agreement | Weighted kappa |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rag-lines | 12 | 7 | 0 | 0 | 5 | 1.000 | 1.000 | 1.000 | 1.000 |
| rag-wide | 10 | 7 | 0 | 0 | 3 | 1.000 | 1.000 | 1.000 | 1.000 |
| same-layout | 12 | 9 | 0 | 0 | 3 | 1.000 | 1.000 | 1.000 | 1.000 |
| read-all | 4 | 4 | 0 | 0 | 0 | 1.000 | - | 1.000 | - |
| timeline-built | 5 | 4 | 0 | 0 | 1 | 1.000 | 1.000 | 1.000 | 1.000 |
| timeline-full | 6 | 5 | 0 | 0 | 1 | 1.000 | 1.000 | 1.000 | 1.000 |
| full-no-spoken | 8 | 2 | 0 | 0 | 6 | 1.000 | 1.000 | 1.000 | 1.000 |
| full-no-marks | 10 | 7 | 0 | 1 | 2 | 0.900 | 0.737 | 0.918 | 0.751 |
| full-no-linking | 12 | 8 | 0 | 0 | 4 | 1.000 | 1.000 | 1.000 | 1.000 |
| rag-small | 8 | 4 | 0 | 0 | 4 | 1.000 | 1.000 | 1.000 | 1.000 |
| rag-history-small | 9 | 6 | 0 | 0 | 3 | 1.000 | 1.000 | 1.000 | 1.000 |
| rag-lines-small | 3 | 3 | 0 | 0 | 0 | 1.000 | - | 1.000 | - |
| rag-wide-small | 14 | 7 | 0 | 0 | 7 | 1.000 | 1.000 | 1.000 | 1.000 |
| same-layout-small | 11 | 5 | 0 | 0 | 6 | 1.000 | 1.000 | 1.000 | 1.000 |
| read-all-small | 7 | 4 | 0 | 0 | 3 | 1.000 | 1.000 | 1.000 | 1.000 |
| timeline-built-small | 7 | 5 | 0 | 0 | 2 | 1.000 | 1.000 | 1.000 | 1.000 |
| timeline-full-small | 9 | 6 | 0 | 0 | 3 | 1.000 | 1.000 | 1.000 | 1.000 |
| rag-new | 16 | 7 | 0 | 0 | 9 | 1.000 | 1.000 | 1.000 | 1.000 |
| rag-history-new | 7 | 1 | 0 | 0 | 6 | 1.000 | 1.000 | 1.000 | 1.000 |
| timeline-tracker | 10 | 6 | 0 | 0 | 4 | 1.000 | 1.000 | 1.000 | 1.000 |
| wide-full | 12 | 10 | 0 | 0 | 2 | 1.000 | 1.000 | 1.000 | 1.000 |
| agent | 0 | 0 | 0 | 0 | 0 | - | - | - | - |
| product | 8 | 3 | 0 | 0 | 5 | 1.000 | 1.000 | 1.000 | 1.000 |
| all | 200 | 120 | 0 | 1 | 79 | 0.995 | 0.990 | 0.996 | 0.991 |

By stratum, counted:

| Stratum | Answers | Graded | Weight | Both correct | Grader only | Hand only | Both incorrect | Agreement | Kappa |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| incorrect | 12186 | 80 | 152.325 | 0 | 0 | 1 | 79 | 0.988 | 0.000 |
| disputed | 10661 | 60 | 177.683 | 60 | 0 | 0 | 0 | 1.000 | - |
| settled | 13609 | 60 | 226.817 | 60 | 0 | 0 | 0 | 1.000 | - |

## The draw for grading by hand

200 answers asked for, drawn by stratum under the seed 20261207 and mixed, listed in `analysis-test.hand-draw.jsonl` for `pnpm eval hand-grade <answers file> --workspace <dir> ... --drawn analysis-test.hand-draw.jsonl`, which shows nothing of an answer's version or stratum. The weight is how many answers each drawn answer stands for.

| Stratum | Meaning | Share | Answers | Drawn | Weight |
| --- | --- | --- | --- | --- | --- |
| incorrect | the AI grader called the answer incorrect | 0.40 | 12186 | 80 | 152.325 |
| disputed | the AI grader called the answer correct and the answer of another version to its question incorrect | 0.30 | 10661 | 60 | 177.683 |
| settled | the AI grader called the answer correct and the answers of every version to its question correct | 0.30 | 13609 | 60 | 226.817 |

## Slices

Accuracy by the AI grader, with the number of answers, by each value of every label the questions carry and by whether the newest statement of the gold answer was among the excerpts shown (`none` where a slice does not apply).

### asks

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| changed-when | 120 | 0.483 (120) | 0.667 (120) | 0.592 (120) | 0.967 (60) | 0.350 (120) | 0.383 (120) | 0.383 (120) | 0.392 (120) | 0.358 (120) | 0.233 (120) | 0.217 (120) | 0.392 (120) | 0.567 (120) | 0.458 (120) | 0.567 (120) | 0.258 (120) | 0.275 (120) | 0.333 (120) | 0.333 (120) | 0.317 (120) | 0.642 (120) | 0.625 (24) | 0.333 (120) |
| tracker-before | 60 | 1.000 (60) | 1.000 (60) | 0.967 (60) | 1.000 (30) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 0.400 (60) | 1.000 (60) | 1.000 (60) | 0.967 (60) | 0.950 (60) | 0.883 (60) | 1.000 (60) | 1.000 (60) | 0.533 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (12) | 1.000 (60) |
| tracker-now | 80 | 0.988 (80) | 1.000 (80) | 1.000 (80) | 1.000 (40) | 1.000 (80) | 1.000 (80) | 0.988 (80) | 0.988 (80) | 1.000 (80) | 0.963 (80) | 0.988 (80) | 0.975 (80) | 0.988 (80) | 1.000 (80) | 0.912 (80) | 1.000 (80) | 1.000 (80) | 0.938 (80) | 0.988 (80) | 1.000 (80) | 1.000 (80) | 1.000 (16) | 0.975 (80) |
| tracker-on-day | 40 | 1.000 (40) | 1.000 (40) | 1.000 (40) | 1.000 (20) | 1.000 (40) | 1.000 (40) | 1.000 (40) | 1.000 (40) | 1.000 (40) | 0.450 (40) | 0.925 (40) | 0.850 (40) | 0.925 (40) | 0.950 (40) | 0.850 (40) | 0.925 (40) | 0.900 (40) | 0.425 (40) | 1.000 (40) | 1.000 (40) | 1.000 (40) | 0.500 (8) | 0.925 (40) |
| tracker-unchanged | 60 | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (30) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 0.983 (60) | 0.900 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (60) | 1.000 (12) | 1.000 (60) |
| unanswerable | 120 | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (60) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (24) | 1.000 (120) |
| value-before | 240 | 0.250 (240) | 0.487 (240) | 0.425 (240) | 0.958 (120) | 0.246 (240) | 0.329 (240) | 0.250 (240) | 0.321 (240) | 0.242 (240) | 0.275 (240) | 0.279 (240) | 0.275 (240) | 0.454 (240) | 0.446 (240) | 0.575 (240) | 0.313 (240) | 0.325 (240) | 0.237 (240) | 0.221 (240) | 0.225 (240) | 0.537 (240) | 0.521 (48) | 0.263 (240) |
| value-now | 960 | 0.662 (960) | 0.780 (960) | 0.706 (960) | 0.994 (480) | 0.630 (960) | 0.640 (960) | 0.645 (960) | 0.640 (960) | 0.627 (960) | 0.609 (960) | 0.606 (960) | 0.620 (960) | 0.700 (960) | 0.666 (960) | 0.781 (960) | 0.594 (960) | 0.614 (960) | 0.634 (960) | 0.632 (960) | 0.631 (960) | 0.762 (960) | 0.677 (192) | 0.496 (960) |

### changes

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 240 | 0.954 (240) | 0.963 (240) | 0.963 (240) | 0.983 (120) | 0.958 (240) | 0.942 (240) | 0.950 (240) | 0.933 (240) | 0.950 (240) | 0.954 (240) | 0.958 (240) | 0.958 (240) | 0.963 (240) | 0.967 (240) | 0.942 (240) | 0.963 (240) | 0.938 (240) | 0.958 (240) | 0.958 (240) | 0.954 (240) | 0.954 (240) | 0.958 (48) | 0.871 (240) |
| 1 | 535 | 0.533 (535) | 0.692 (535) | 0.615 (535) | 0.992 (265) | 0.482 (535) | 0.507 (535) | 0.499 (535) | 0.505 (535) | 0.479 (535) | 0.471 (535) | 0.479 (535) | 0.503 (535) | 0.637 (535) | 0.563 (535) | 0.725 (535) | 0.462 (535) | 0.475 (535) | 0.480 (535) | 0.471 (535) | 0.473 (535) | 0.697 (535) | 0.602 (103) | 0.361 (535) |
| 2 | 365 | 0.447 (365) | 0.636 (365) | 0.526 (365) | 0.983 (180) | 0.405 (365) | 0.441 (365) | 0.430 (365) | 0.449 (365) | 0.411 (365) | 0.373 (365) | 0.356 (365) | 0.386 (365) | 0.512 (365) | 0.493 (365) | 0.658 (365) | 0.370 (365) | 0.414 (365) | 0.408 (365) | 0.403 (365) | 0.400 (365) | 0.616 (365) | 0.521 (71) | 0.342 (365) |
| 4 | 180 | 0.428 (180) | 0.628 (180) | 0.550 (180) | 0.968 (95) | 0.389 (180) | 0.450 (180) | 0.406 (180) | 0.444 (180) | 0.383 (180) | 0.344 (180) | 0.328 (180) | 0.378 (180) | 0.500 (180) | 0.489 (180) | 0.567 (180) | 0.350 (180) | 0.389 (180) | 0.389 (180) | 0.394 (180) | 0.389 (180) | 0.617 (180) | 0.595 (42) | 0.289 (180) |
| none | 360 | 0.997 (360) | 1.000 (360) | 0.994 (360) | 1.000 (180) | 1.000 (360) | 1.000 (360) | 0.997 (360) | 0.997 (360) | 1.000 (360) | 0.831 (360) | 0.989 (360) | 0.978 (360) | 0.983 (360) | 0.983 (360) | 0.928 (360) | 0.992 (360) | 0.989 (360) | 0.844 (360) | 0.997 (360) | 1.000 (360) | 1.000 (360) | 0.944 (72) | 0.986 (360) |

### daysSinceLastChange

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4 | 27 | 0.370 (27) | 0.667 (27) | 0.444 (27) | 1.000 (14) | 0.259 (27) | 0.333 (27) | 0.259 (27) | 0.333 (27) | 0.259 (27) | 0.259 (27) | 0.333 (27) | 0.296 (27) | 0.593 (27) | 0.444 (27) | 0.704 (27) | 0.333 (27) | 0.481 (27) | 0.222 (27) | 0.222 (27) | 0.222 (27) | 0.667 (27) | 0.286 (7) | 0.185 (27) |
| 5 | 27 | 0.370 (27) | 0.667 (27) | 0.593 (27) | 1.000 (13) | 0.296 (27) | 0.333 (27) | 0.333 (27) | 0.370 (27) | 0.370 (27) | 0.370 (27) | 0.370 (27) | 0.370 (27) | 0.704 (27) | 0.519 (27) | 0.704 (27) | 0.333 (27) | 0.296 (27) | 0.296 (27) | 0.296 (27) | 0.296 (27) | 0.704 (27) | 0.000 (2) | 0.259 (27) |
| 6 | 14 | 0.571 (14) | 0.643 (14) | 0.786 (14) | 1.000 (6) | 0.643 (14) | 0.571 (14) | 0.571 (14) | 0.500 (14) | 0.571 (14) | 0.571 (14) | 0.571 (14) | 0.571 (14) | 0.643 (14) | 0.714 (14) | 0.714 (14) | 0.571 (14) | 0.500 (14) | 0.643 (14) | 0.643 (14) | 0.643 (14) | 0.714 (14) | 1.000 (5) | 0.500 (14) |
| 9 | 19 | 0.526 (19) | 0.684 (19) | 0.632 (19) | 1.000 (10) | 0.368 (19) | 0.474 (19) | 0.526 (19) | 0.474 (19) | 0.316 (19) | 0.263 (19) | 0.263 (19) | 0.368 (19) | 0.579 (19) | 0.368 (19) | 0.737 (19) | 0.263 (19) | 0.421 (19) | 0.421 (19) | 0.368 (19) | 0.368 (19) | 0.789 (19) | 0.667 (3) | 0.474 (19) |
| 10 | 41 | 0.415 (41) | 0.561 (41) | 0.463 (41) | 1.000 (22) | 0.317 (41) | 0.317 (41) | 0.341 (41) | 0.341 (41) | 0.317 (41) | 0.390 (41) | 0.415 (41) | 0.390 (41) | 0.585 (41) | 0.439 (41) | 0.683 (41) | 0.439 (41) | 0.488 (41) | 0.293 (41) | 0.293 (41) | 0.293 (41) | 0.585 (41) | 0.333 (6) | 0.220 (41) |
| 11 | 35 | 0.371 (35) | 0.571 (35) | 0.457 (35) | 1.000 (24) | 0.200 (35) | 0.314 (35) | 0.229 (35) | 0.314 (35) | 0.200 (35) | 0.314 (35) | 0.343 (35) | 0.371 (35) | 0.543 (35) | 0.400 (35) | 0.686 (35) | 0.314 (35) | 0.371 (35) | 0.171 (35) | 0.171 (35) | 0.229 (35) | 0.657 (35) | 0.222 (9) | 0.200 (35) |
| 12 | 20 | 0.450 (20) | 0.700 (20) | 0.500 (20) | 1.000 (16) | 0.300 (20) | 0.250 (20) | 0.350 (20) | 0.250 (20) | 0.300 (20) | 0.300 (20) | 0.250 (20) | 0.400 (20) | 0.550 (20) | 0.550 (20) | 0.750 (20) | 0.300 (20) | 0.350 (20) | 0.350 (20) | 0.300 (20) | 0.300 (20) | 0.650 (20) | 0.571 (7) | 0.250 (20) |
| 13 | 7 | 0.143 (7) | 0.429 (7) | 0.429 (7) | 1.000 (6) | 0.143 (7) | 0.714 (7) | 0.714 (7) | 0.714 (7) | 0.143 (7) | 0.143 (7) | 0.143 (7) | 0.143 (7) | 0.429 (7) | 0.429 (7) | 0.714 (7) | 0.143 (7) | 0.571 (7) | 0.143 (7) | 0.143 (7) | 0.143 (7) | 0.857 (7) | 1.000 (2) | 0.714 (7) |
| 16 | 13 | 0.692 (13) | 0.846 (13) | 0.769 (13) | 1.000 (9) | 0.615 (13) | 0.769 (13) | 0.692 (13) | 0.769 (13) | 0.615 (13) | 0.538 (13) | 0.538 (13) | 0.615 (13) | 0.615 (13) | 0.692 (13) | 0.923 (13) | 0.615 (13) | 0.692 (13) | 0.615 (13) | 0.615 (13) | 0.615 (13) | 0.846 (13) | 0.667 (6) | 0.692 (13) |
| 17 | 36 | 0.528 (36) | 0.722 (36) | 0.611 (36) | 0.938 (16) | 0.361 (36) | 0.389 (36) | 0.361 (36) | 0.389 (36) | 0.444 (36) | 0.472 (36) | 0.417 (36) | 0.500 (36) | 0.667 (36) | 0.583 (36) | 0.639 (36) | 0.500 (36) | 0.444 (36) | 0.389 (36) | 0.361 (36) | 0.361 (36) | 0.694 (36) | 1.000 (1) | 0.333 (36) |
| 18 | 32 | 0.313 (32) | 0.594 (32) | 0.406 (32) | 1.000 (13) | 0.281 (32) | 0.531 (32) | 0.375 (32) | 0.531 (32) | 0.281 (32) | 0.344 (32) | 0.313 (32) | 0.313 (32) | 0.438 (32) | 0.406 (32) | 0.531 (32) | 0.344 (32) | 0.469 (32) | 0.281 (32) | 0.281 (32) | 0.281 (32) | 0.719 (32) | 0.667 (9) | 0.344 (32) |
| 19 | 18 | 0.444 (18) | 0.500 (18) | 0.444 (18) | 1.000 (12) | 0.444 (18) | 0.556 (18) | 0.444 (18) | 0.500 (18) | 0.444 (18) | 0.500 (18) | 0.500 (18) | 0.500 (18) | 0.500 (18) | 0.500 (18) | 0.778 (18) | 0.500 (18) | 0.500 (18) | 0.444 (18) | 0.444 (18) | 0.444 (18) | 0.556 (18) | 0.500 (8) | 0.278 (18) |
| 20 | 21 | 0.476 (21) | 0.571 (21) | 0.571 (21) | 1.000 (11) | 0.476 (21) | 0.381 (21) | 0.571 (21) | 0.381 (21) | 0.476 (21) | 0.524 (21) | 0.476 (21) | 0.524 (21) | 0.476 (21) | 0.619 (21) | 0.619 (21) | 0.476 (21) | 0.429 (21) | 0.476 (21) | 0.476 (21) | 0.476 (21) | 0.524 (21) | 0.500 (4) | 0.476 (21) |
| 23 | 12 | 0.500 (12) | 0.750 (12) | 0.500 (12) | 1.000 (5) | 0.500 (12) | 0.500 (12) | 0.500 (12) | 0.500 (12) | 0.500 (12) | 0.333 (12) | 0.333 (12) | 0.250 (12) | 0.500 (12) | 0.417 (12) | 0.833 (12) | 0.500 (12) | 0.417 (12) | 0.500 (12) | 0.500 (12) | 0.500 (12) | 0.750 (12) | 0.333 (3) | 0.500 (12) |
| 24 | 34 | 0.500 (34) | 0.706 (34) | 0.529 (34) | 0.960 (25) | 0.500 (34) | 0.647 (34) | 0.471 (34) | 0.647 (34) | 0.500 (34) | 0.588 (34) | 0.559 (34) | 0.588 (34) | 0.588 (34) | 0.647 (34) | 0.794 (34) | 0.529 (34) | 0.618 (34) | 0.500 (34) | 0.500 (34) | 0.500 (34) | 0.676 (34) | 0.444 (9) | 0.441 (34) |
| 25 | 35 | 0.486 (35) | 0.657 (35) | 0.571 (35) | 0.909 (11) | 0.457 (35) | 0.543 (35) | 0.486 (35) | 0.543 (35) | 0.457 (35) | 0.457 (35) | 0.457 (35) | 0.457 (35) | 0.686 (35) | 0.543 (35) | 0.600 (35) | 0.400 (35) | 0.543 (35) | 0.457 (35) | 0.457 (35) | 0.457 (35) | 0.686 (35) | 0.200 (5) | 0.286 (35) |
| 26 | 22 | 0.273 (22) | 0.364 (22) | 0.364 (22) | 1.000 (9) | 0.273 (22) | 0.273 (22) | 0.227 (22) | 0.273 (22) | 0.273 (22) | 0.273 (22) | 0.318 (22) | 0.318 (22) | 0.409 (22) | 0.409 (22) | 0.591 (22) | 0.318 (22) | 0.273 (22) | 0.227 (22) | 0.227 (22) | 0.227 (22) | 0.409 (22) | 0.000 (1) | 0.227 (22) |
| 27 | 23 | 0.652 (23) | 0.696 (23) | 0.696 (23) | 0.833 (6) | 0.522 (23) | 0.609 (23) | 0.565 (23) | 0.609 (23) | 0.565 (23) | 0.565 (23) | 0.565 (23) | 0.522 (23) | 0.522 (23) | 0.696 (23) | 0.739 (23) | 0.565 (23) | 0.478 (23) | 0.565 (23) | 0.565 (23) | 0.565 (23) | 0.652 (23) | - (0) | 0.522 (23) |
| 30 | 13 | 0.308 (13) | 0.615 (13) | 0.538 (13) | 1.000 (5) | 0.231 (13) | 0.231 (13) | 0.231 (13) | 0.231 (13) | 0.231 (13) | 0.308 (13) | 0.231 (13) | 0.462 (13) | 0.615 (13) | 0.538 (13) | 0.846 (13) | 0.385 (13) | 0.308 (13) | 0.231 (13) | 0.231 (13) | 0.231 (13) | 0.615 (13) | - (0) | 0.154 (13) |
| 31 | 36 | 0.389 (36) | 0.639 (36) | 0.556 (36) | 1.000 (23) | 0.417 (36) | 0.444 (36) | 0.417 (36) | 0.417 (36) | 0.389 (36) | 0.417 (36) | 0.417 (36) | 0.444 (36) | 0.528 (36) | 0.528 (36) | 0.639 (36) | 0.472 (36) | 0.500 (36) | 0.417 (36) | 0.389 (36) | 0.389 (36) | 0.611 (36) | 0.714 (7) | 0.250 (36) |
| 32 | 57 | 0.456 (57) | 0.772 (57) | 0.632 (57) | 1.000 (22) | 0.439 (57) | 0.526 (57) | 0.456 (57) | 0.526 (57) | 0.439 (57) | 0.386 (57) | 0.386 (57) | 0.404 (57) | 0.667 (57) | 0.491 (57) | 0.649 (57) | 0.404 (57) | 0.474 (57) | 0.439 (57) | 0.439 (57) | 0.439 (57) | 0.807 (57) | 0.273 (11) | 0.316 (57) |
| 33 | 35 | 0.371 (35) | 0.600 (35) | 0.457 (35) | 1.000 (19) | 0.314 (35) | 0.343 (35) | 0.400 (35) | 0.343 (35) | 0.286 (35) | 0.200 (35) | 0.257 (35) | 0.314 (35) | 0.429 (35) | 0.429 (35) | 0.571 (35) | 0.286 (35) | 0.286 (35) | 0.314 (35) | 0.314 (35) | 0.286 (35) | 0.543 (35) | 0.800 (5) | 0.200 (35) |
| 34 | 14 | 0.357 (14) | 0.429 (14) | 0.500 (14) | 1.000 (5) | 0.357 (14) | 0.286 (14) | 0.286 (14) | 0.286 (14) | 0.286 (14) | 0.214 (14) | 0.214 (14) | 0.214 (14) | 0.357 (14) | 0.357 (14) | 0.929 (14) | 0.214 (14) | 0.214 (14) | 0.357 (14) | 0.357 (14) | 0.357 (14) | 0.429 (14) | 0.667 (3) | 0.214 (14) |
| 37 | 26 | 0.692 (26) | 0.808 (26) | 0.615 (26) | 1.000 (8) | 0.577 (26) | 0.577 (26) | 0.615 (26) | 0.538 (26) | 0.577 (26) | 0.615 (26) | 0.538 (26) | 0.654 (26) | 0.769 (26) | 0.615 (26) | 0.808 (26) | 0.500 (26) | 0.615 (26) | 0.577 (26) | 0.577 (26) | 0.577 (26) | 0.731 (26) | 0.667 (3) | 0.500 (26) |
| 38 | 40 | 0.425 (40) | 0.575 (40) | 0.500 (40) | 1.000 (17) | 0.400 (40) | 0.375 (40) | 0.400 (40) | 0.375 (40) | 0.400 (40) | 0.400 (40) | 0.400 (40) | 0.425 (40) | 0.500 (40) | 0.475 (40) | 0.650 (40) | 0.350 (40) | 0.400 (40) | 0.400 (40) | 0.400 (40) | 0.400 (40) | 0.500 (40) | 0.222 (9) | 0.275 (40) |
| 39 | 51 | 0.431 (51) | 0.569 (51) | 0.510 (51) | 1.000 (21) | 0.412 (51) | 0.431 (51) | 0.431 (51) | 0.451 (51) | 0.412 (51) | 0.314 (51) | 0.294 (51) | 0.392 (51) | 0.490 (51) | 0.490 (51) | 0.706 (51) | 0.353 (51) | 0.373 (51) | 0.412 (51) | 0.412 (51) | 0.412 (51) | 0.529 (51) | 0.200 (5) | 0.353 (51) |
| 40 | 21 | 0.667 (21) | 0.667 (21) | 0.667 (21) | 1.000 (14) | 0.619 (21) | 0.619 (21) | 0.667 (21) | 0.619 (21) | 0.619 (21) | 0.476 (21) | 0.524 (21) | 0.476 (21) | 0.524 (21) | 0.476 (21) | 0.571 (21) | 0.429 (21) | 0.333 (21) | 0.619 (21) | 0.619 (21) | 0.619 (21) | 0.619 (21) | 0.875 (8) | 0.429 (21) |
| 41 | 28 | 0.714 (28) | 0.821 (28) | 0.821 (28) | 0.938 (16) | 0.643 (28) | 0.679 (28) | 0.607 (28) | 0.679 (28) | 0.607 (28) | 0.536 (28) | 0.464 (28) | 0.607 (28) | 0.643 (28) | 0.571 (28) | 0.571 (28) | 0.500 (28) | 0.429 (28) | 0.643 (28) | 0.643 (28) | 0.643 (28) | 0.857 (28) | 1.000 (8) | 0.464 (28) |
| 44 | 17 | 0.765 (17) | 0.824 (17) | 0.824 (17) | 1.000 (6) | 0.647 (17) | 0.471 (17) | 0.588 (17) | 0.471 (17) | 0.647 (17) | 0.647 (17) | 0.529 (17) | 0.765 (17) | 0.765 (17) | 0.765 (17) | 0.765 (17) | 0.647 (17) | 0.529 (17) | 0.647 (17) | 0.647 (17) | 0.647 (17) | 0.529 (17) | 1.000 (2) | 0.412 (17) |
| 45 | 23 | 0.391 (23) | 0.783 (23) | 0.522 (23) | 1.000 (14) | 0.391 (23) | 0.565 (23) | 0.391 (23) | 0.565 (23) | 0.435 (23) | 0.261 (23) | 0.217 (23) | 0.217 (23) | 0.478 (23) | 0.391 (23) | 0.478 (23) | 0.174 (23) | 0.391 (23) | 0.391 (23) | 0.391 (23) | 0.391 (23) | 0.739 (23) | 0.800 (10) | 0.174 (23) |
| 46 | 17 | 0.529 (17) | 0.588 (17) | 0.529 (17) | 0.800 (10) | 0.529 (17) | 0.412 (17) | 0.471 (17) | 0.471 (17) | 0.529 (17) | 0.471 (17) | 0.412 (17) | 0.412 (17) | 0.529 (17) | 0.588 (17) | 0.471 (17) | 0.353 (17) | 0.353 (17) | 0.529 (17) | 0.529 (17) | 0.529 (17) | 0.588 (17) | 0.667 (6) | 0.412 (17) |
| 47 | 18 | 0.444 (18) | 0.611 (18) | 0.500 (18) | 1.000 (11) | 0.444 (18) | 0.389 (18) | 0.444 (18) | 0.389 (18) | 0.444 (18) | 0.444 (18) | 0.444 (18) | 0.444 (18) | 0.556 (18) | 0.444 (18) | 0.778 (18) | 0.389 (18) | 0.444 (18) | 0.444 (18) | 0.444 (18) | 0.444 (18) | 0.556 (18) | 0.500 (8) | 0.333 (18) |
| 48 | 12 | 0.750 (12) | 0.833 (12) | 0.833 (12) | 1.000 (5) | 0.667 (12) | 0.333 (12) | 0.750 (12) | 0.333 (12) | 0.667 (12) | 0.417 (12) | 0.417 (12) | 0.500 (12) | 0.500 (12) | 0.583 (12) | 0.750 (12) | 0.500 (12) | 0.250 (12) | 0.750 (12) | 0.750 (12) | 0.750 (12) | 0.500 (12) | 0.750 (4) | 0.167 (12) |
| 51 | 11 | 0.636 (11) | 0.818 (11) | 0.818 (11) | 1.000 (8) | 0.636 (11) | 0.636 (11) | 0.636 (11) | 0.636 (11) | 0.636 (11) | 0.545 (11) | 0.636 (11) | 0.636 (11) | 0.818 (11) | 0.818 (11) | 0.636 (11) | 0.364 (11) | 0.455 (11) | 0.636 (11) | 0.636 (11) | 0.636 (11) | 0.818 (11) | 1.000 (2) | 0.455 (11) |
| 52 | 25 | 0.480 (25) | 0.720 (25) | 0.680 (25) | 1.000 (8) | 0.440 (25) | 0.520 (25) | 0.440 (25) | 0.520 (25) | 0.440 (25) | 0.360 (25) | 0.400 (25) | 0.400 (25) | 0.640 (25) | 0.600 (25) | 0.640 (25) | 0.320 (25) | 0.440 (25) | 0.440 (25) | 0.440 (25) | 0.440 (25) | 0.720 (25) | 0.667 (6) | 0.240 (25) |
| 53 | 38 | 0.395 (38) | 0.658 (38) | 0.500 (38) | 1.000 (18) | 0.447 (38) | 0.395 (38) | 0.447 (38) | 0.395 (38) | 0.447 (38) | 0.421 (38) | 0.368 (38) | 0.342 (38) | 0.500 (38) | 0.474 (38) | 0.553 (38) | 0.368 (38) | 0.342 (38) | 0.421 (38) | 0.421 (38) | 0.421 (38) | 0.579 (38) | 0.667 (9) | 0.211 (38) |
| 54 | 22 | 0.545 (22) | 0.636 (22) | 0.591 (22) | 0.900 (10) | 0.545 (22) | 0.545 (22) | 0.455 (22) | 0.545 (22) | 0.500 (22) | 0.409 (22) | 0.455 (22) | 0.545 (22) | 0.455 (22) | 0.545 (22) | 0.682 (22) | 0.455 (22) | 0.500 (22) | 0.545 (22) | 0.500 (22) | 0.500 (22) | 0.636 (22) | - (0) | 0.409 (22) |
| 55 | 23 | 0.783 (23) | 0.826 (23) | 0.739 (23) | 1.000 (17) | 0.739 (23) | 0.652 (23) | 0.739 (23) | 0.652 (23) | 0.696 (23) | 0.652 (23) | 0.565 (23) | 0.609 (23) | 0.652 (23) | 0.696 (23) | 0.783 (23) | 0.565 (23) | 0.478 (23) | 0.696 (23) | 0.696 (23) | 0.696 (23) | 0.783 (23) | 0.800 (5) | 0.478 (23) |
| 58 | 12 | 0.667 (12) | 0.667 (12) | 0.667 (12) | 1.000 (6) | 0.667 (12) | 0.667 (12) | 0.667 (12) | 0.667 (12) | 0.667 (12) | 0.583 (12) | 0.667 (12) | 0.667 (12) | 0.667 (12) | 0.583 (12) | 0.500 (12) | 0.583 (12) | 0.583 (12) | 0.667 (12) | 0.667 (12) | 0.667 (12) | 0.667 (12) | 0.500 (2) | 0.583 (12) |
| 59 | 22 | 0.591 (22) | 0.727 (22) | 0.636 (22) | 1.000 (13) | 0.545 (22) | 0.682 (22) | 0.636 (22) | 0.727 (22) | 0.591 (22) | 0.409 (22) | 0.455 (22) | 0.455 (22) | 0.591 (22) | 0.591 (22) | 0.818 (22) | 0.455 (22) | 0.500 (22) | 0.636 (22) | 0.591 (22) | 0.591 (22) | 0.818 (22) | 0.667 (3) | 0.500 (22) |
| 60 | 10 | 0.500 (10) | 0.700 (10) | 0.600 (10) | 1.000 (3) | 0.500 (10) | 0.600 (10) | 0.600 (10) | 0.600 (10) | 0.500 (10) | 0.300 (10) | 0.400 (10) | 0.400 (10) | 0.600 (10) | 0.500 (10) | 0.800 (10) | 0.400 (10) | 0.400 (10) | 0.500 (10) | 0.500 (10) | 0.500 (10) | 0.800 (10) | 0.000 (2) | 0.600 (10) |
| 61 | 18 | 0.333 (18) | 0.444 (18) | 0.500 (18) | 1.000 (10) | 0.278 (18) | 0.333 (18) | 0.333 (18) | 0.333 (18) | 0.278 (18) | 0.278 (18) | 0.333 (18) | 0.278 (18) | 0.444 (18) | 0.444 (18) | 0.667 (18) | 0.278 (18) | 0.389 (18) | 0.278 (18) | 0.278 (18) | 0.278 (18) | 0.444 (18) | 1.000 (1) | 0.278 (18) |
| 62 | 7 | 0.286 (7) | 0.571 (7) | 0.286 (7) | 1.000 (2) | 0.286 (7) | 0.286 (7) | 0.286 (7) | 0.286 (7) | 0.286 (7) | 0.143 (7) | 0.143 (7) | 0.143 (7) | 0.429 (7) | 0.143 (7) | 0.143 (7) | 0.143 (7) | 0.143 (7) | 0.286 (7) | 0.286 (7) | 0.286 (7) | 0.571 (7) | - (0) | 0.286 (7) |
| 65 | 8 | 0.875 (8) | 1.000 (8) | 1.000 (8) | 1.000 (2) | 0.875 (8) | 0.875 (8) | 0.875 (8) | 0.875 (8) | 0.875 (8) | 0.875 (8) | 0.875 (8) | 0.750 (8) | 0.750 (8) | 0.750 (8) | 0.750 (8) | 0.750 (8) | 0.500 (8) | 0.875 (8) | 0.875 (8) | 0.875 (8) | 1.000 (8) | 1.000 (2) | 0.750 (8) |
| 66 | 6 | 0.833 (6) | 1.000 (6) | 1.000 (6) | 1.000 (3) | 0.833 (6) | 0.500 (6) | 0.667 (6) | 0.500 (6) | 0.833 (6) | 0.833 (6) | 0.833 (6) | 0.833 (6) | 1.000 (6) | 1.000 (6) | 1.000 (6) | 0.833 (6) | 0.667 (6) | 0.833 (6) | 0.833 (6) | 0.833 (6) | 0.667 (6) | 1.000 (1) | 0.500 (6) |
| 67 | 12 | 0.333 (12) | 0.583 (12) | 0.417 (12) | 1.000 (4) | 0.333 (12) | 0.500 (12) | 0.333 (12) | 0.500 (12) | 0.333 (12) | 0.333 (12) | 0.333 (12) | 0.333 (12) | 0.583 (12) | 0.500 (12) | 0.667 (12) | 0.333 (12) | 0.417 (12) | 0.250 (12) | 0.250 (12) | 0.250 (12) | 0.750 (12) | 1.000 (2) | 0.333 (12) |
| 68 | 4 | 0.500 (4) | 0.500 (4) | 0.500 (4) | 1.000 (1) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.250 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.000 (1) | 0.250 (4) |
| 69 | 3 | 0.333 (3) | 1.000 (3) | 1.000 (3) | 1.000 (1) | 0.667 (3) | 0.667 (3) | 0.333 (3) | 0.667 (3) | 0.667 (3) | 0.667 (3) | 1.000 (3) | 0.333 (3) | 0.667 (3) | 0.333 (3) | 0.667 (3) | 0.667 (3) | 0.667 (3) | 0.333 (3) | 0.333 (3) | 0.333 (3) | 0.667 (3) | - (0) | 0.333 (3) |
| 72 | 2 | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | 1.000 (2) | - (0) | 0.500 (2) |
| 73 | 4 | 0.500 (4) | 0.500 (4) | 0.500 (4) | 1.000 (4) | 0.250 (4) | 0.750 (4) | 0.500 (4) | 0.750 (4) | 0.250 (4) | 0.500 (4) | 0.250 (4) | 0.500 (4) | 0.750 (4) | 0.500 (4) | 1.000 (4) | 0.250 (4) | 0.750 (4) | 0.500 (4) | 0.500 (4) | 0.250 (4) | 1.000 (4) | 0.000 (2) | 0.250 (4) |
| 74 | 4 | 1.000 (4) | 1.000 (4) | 1.000 (4) | 1.000 (1) | 0.750 (4) | 1.000 (4) | 1.000 (4) | 1.000 (4) | 0.750 (4) | 0.750 (4) | 0.750 (4) | 1.000 (4) | 1.000 (4) | 1.000 (4) | 0.750 (4) | 0.750 (4) | 0.750 (4) | 0.750 (4) | 0.750 (4) | 0.750 (4) | 1.000 (4) | 1.000 (1) | 1.000 (4) |
| 75 | 4 | 0.750 (4) | 0.500 (4) | 0.500 (4) | 1.000 (2) | 0.750 (4) | 0.250 (4) | 0.500 (4) | 0.250 (4) | 0.500 (4) | 0.500 (4) | 0.500 (4) | 0.750 (4) | 0.500 (4) | 0.750 (4) | 0.750 (4) | 0.500 (4) | 0.500 (4) | 0.750 (4) | 0.750 (4) | 0.500 (4) | 0.500 (4) | - (0) | 0.250 (4) |
| 76 | 1 | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 1.000 (1) | 0.000 (1) |
| none | 600 | 0.980 (600) | 0.985 (600) | 0.982 (600) | 0.993 (300) | 0.983 (600) | 0.977 (600) | 0.978 (600) | 0.972 (600) | 0.980 (600) | 0.880 (600) | 0.977 (600) | 0.970 (600) | 0.975 (600) | 0.977 (600) | 0.933 (600) | 0.980 (600) | 0.968 (600) | 0.890 (600) | 0.982 (600) | 0.982 (600) | 0.982 (600) | 0.950 (120) | 0.940 (600) |

### firstPlace

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| chat | 440 | 0.543 (440) | 0.691 (440) | 0.632 (440) | 0.986 (221) | 0.539 (440) | 0.541 (440) | 0.561 (440) | 0.548 (440) | 0.536 (440) | 0.505 (440) | 0.507 (440) | 0.507 (440) | 0.600 (440) | 0.575 (440) | 0.725 (440) | 0.473 (440) | 0.505 (440) | 0.548 (440) | 0.545 (440) | 0.541 (440) | 0.657 (440) | 0.674 (92) | 0.423 (440) |
| document | 432 | 0.611 (432) | 0.741 (432) | 0.676 (432) | 0.986 (213) | 0.519 (432) | 0.560 (432) | 0.525 (432) | 0.560 (432) | 0.523 (432) | 0.549 (432) | 0.542 (432) | 0.611 (432) | 0.701 (432) | 0.655 (432) | 0.741 (432) | 0.576 (432) | 0.572 (432) | 0.512 (432) | 0.509 (432) | 0.507 (432) | 0.745 (432) | 0.566 (83) | 0.424 (432) |
| meeting | 448 | 0.560 (448) | 0.719 (448) | 0.627 (448) | 0.982 (226) | 0.547 (448) | 0.578 (448) | 0.560 (448) | 0.569 (448) | 0.538 (448) | 0.491 (448) | 0.487 (448) | 0.493 (448) | 0.629 (448) | 0.592 (448) | 0.708 (448) | 0.489 (448) | 0.516 (448) | 0.545 (448) | 0.536 (448) | 0.538 (448) | 0.730 (448) | 0.685 (89) | 0.469 (448) |
| none | 360 | 0.997 (360) | 1.000 (360) | 0.994 (360) | 1.000 (180) | 1.000 (360) | 1.000 (360) | 0.997 (360) | 0.997 (360) | 1.000 (360) | 0.831 (360) | 0.989 (360) | 0.978 (360) | 0.983 (360) | 0.983 (360) | 0.928 (360) | 0.992 (360) | 0.989 (360) | 0.844 (360) | 0.997 (360) | 1.000 (360) | 1.000 (360) | 0.944 (72) | 0.986 (360) |

### lastChangePlace

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| chat | 351 | 0.362 (351) | 0.550 (351) | 0.464 (351) | 0.989 (180) | 0.302 (351) | 0.362 (351) | 0.376 (351) | 0.376 (351) | 0.302 (351) | 0.328 (351) | 0.325 (351) | 0.348 (351) | 0.473 (351) | 0.433 (351) | 0.707 (351) | 0.356 (351) | 0.390 (351) | 0.302 (351) | 0.293 (351) | 0.293 (351) | 0.581 (351) | 0.486 (72) | 0.325 (351) |
| document | 362 | 0.807 (362) | 0.873 (362) | 0.848 (362) | 0.989 (178) | 0.765 (362) | 0.699 (362) | 0.762 (362) | 0.693 (362) | 0.754 (362) | 0.641 (362) | 0.641 (362) | 0.696 (362) | 0.727 (362) | 0.749 (362) | 0.704 (362) | 0.608 (362) | 0.555 (362) | 0.771 (362) | 0.768 (362) | 0.760 (362) | 0.801 (362) | 0.871 (70) | 0.536 (362) |
| meeting | 367 | 0.289 (367) | 0.561 (367) | 0.409 (367) | 0.978 (182) | 0.253 (367) | 0.362 (367) | 0.243 (367) | 0.357 (367) | 0.262 (367) | 0.281 (367) | 0.270 (367) | 0.283 (367) | 0.515 (367) | 0.398 (367) | 0.619 (367) | 0.272 (367) | 0.373 (367) | 0.248 (367) | 0.243 (367) | 0.248 (367) | 0.586 (367) | 0.378 (74) | 0.169 (367) |
| none | 600 | 0.980 (600) | 0.985 (600) | 0.982 (600) | 0.993 (300) | 0.983 (600) | 0.977 (600) | 0.978 (600) | 0.972 (600) | 0.980 (600) | 0.880 (600) | 0.977 (600) | 0.970 (600) | 0.975 (600) | 0.977 (600) | 0.933 (600) | 0.980 (600) | 0.968 (600) | 0.890 (600) | 0.982 (600) | 0.982 (600) | 0.982 (600) | 0.950 (120) | 0.940 (600) |

### lastChangeWording

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| other | 355 | 0.406 (355) | 0.535 (355) | 0.465 (355) | 0.983 (173) | 0.380 (355) | 0.408 (355) | 0.403 (355) | 0.406 (355) | 0.375 (355) | 0.327 (355) | 0.315 (355) | 0.346 (355) | 0.425 (355) | 0.375 (355) | 0.530 (355) | 0.307 (355) | 0.304 (355) | 0.392 (355) | 0.386 (355) | 0.383 (355) | 0.538 (355) | 0.574 (68) | 0.285 (355) |
| reference | 359 | 0.326 (359) | 0.646 (359) | 0.468 (359) | 0.983 (180) | 0.256 (359) | 0.370 (359) | 0.298 (359) | 0.384 (359) | 0.267 (359) | 0.298 (359) | 0.292 (359) | 0.312 (359) | 0.540 (359) | 0.421 (359) | 0.663 (359) | 0.304 (359) | 0.384 (359) | 0.256 (359) | 0.248 (359) | 0.251 (359) | 0.682 (359) | 0.427 (75) | 0.226 (359) |
| same | 366 | 0.721 (366) | 0.801 (366) | 0.784 (366) | 0.989 (187) | 0.680 (366) | 0.642 (366) | 0.675 (366) | 0.634 (366) | 0.672 (366) | 0.620 (366) | 0.623 (366) | 0.664 (366) | 0.746 (366) | 0.779 (366) | 0.831 (366) | 0.620 (366) | 0.626 (366) | 0.669 (366) | 0.667 (366) | 0.664 (366) | 0.746 (366) | 0.726 (73) | 0.514 (366) |
| none | 600 | 0.980 (600) | 0.985 (600) | 0.982 (600) | 0.993 (300) | 0.983 (600) | 0.977 (600) | 0.978 (600) | 0.972 (600) | 0.980 (600) | 0.880 (600) | 0.977 (600) | 0.970 (600) | 0.975 (600) | 0.977 (600) | 0.933 (600) | 0.980 (600) | 0.968 (600) | 0.890 (600) | 0.982 (600) | 0.982 (600) | 0.982 (600) | 0.950 (120) | 0.940 (600) |

### lookAlike

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| echo | 235 | 0.468 (235) | 0.647 (235) | 0.566 (235) | 1.000 (117) | 0.443 (235) | 0.464 (235) | 0.468 (235) | 0.468 (235) | 0.434 (235) | 0.413 (235) | 0.387 (235) | 0.426 (235) | 0.532 (235) | 0.498 (235) | 0.634 (235) | 0.409 (235) | 0.451 (235) | 0.447 (235) | 0.438 (235) | 0.434 (235) | 0.647 (235) | 0.522 (46) | 0.362 (235) |
| narrower | 216 | 0.648 (216) | 0.708 (216) | 0.694 (216) | 0.927 (110) | 0.620 (216) | 0.625 (216) | 0.625 (216) | 0.597 (216) | 0.611 (216) | 0.588 (216) | 0.597 (216) | 0.625 (216) | 0.648 (216) | 0.662 (216) | 0.704 (216) | 0.579 (216) | 0.588 (216) | 0.630 (216) | 0.625 (216) | 0.616 (216) | 0.731 (216) | 0.810 (42) | 0.546 (216) |
| proposal | 201 | 0.667 (201) | 0.806 (201) | 0.721 (201) | 0.981 (103) | 0.632 (201) | 0.682 (201) | 0.662 (201) | 0.687 (201) | 0.637 (201) | 0.597 (201) | 0.602 (201) | 0.612 (201) | 0.726 (201) | 0.677 (201) | 0.771 (201) | 0.597 (201) | 0.627 (201) | 0.632 (201) | 0.632 (201) | 0.632 (201) | 0.816 (201) | 0.674 (43) | 0.547 (201) |
| none | 1028 | 0.709 (1028) | 0.816 (1028) | 0.760 (1028) | 1.000 (510) | 0.682 (1028) | 0.698 (1028) | 0.687 (1028) | 0.700 (1028) | 0.682 (1028) | 0.617 (1028) | 0.671 (1028) | 0.683 (1028) | 0.770 (1028) | 0.738 (1028) | 0.811 (1028) | 0.673 (1028) | 0.678 (1028) | 0.625 (1028) | 0.675 (1028) | 0.677 (1028) | 0.802 (1028) | 0.737 (205) | 0.604 (1028) |

### primary

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| false | 960 | 0.735 (960) | 0.821 (960) | 0.794 (960) | 0.981 (480) | 0.720 (960) | 0.741 (960) | 0.722 (960) | 0.736 (960) | 0.718 (960) | 0.648 (960) | 0.707 (960) | 0.724 (960) | 0.794 (960) | 0.779 (960) | 0.798 (960) | 0.723 (960) | 0.721 (960) | 0.657 (960) | 0.710 (960) | 0.709 (960) | 0.828 (960) | 0.802 (192) | 0.695 (960) |
| true | 720 | 0.565 (720) | 0.719 (720) | 0.621 (720) | 0.997 (360) | 0.521 (720) | 0.539 (720) | 0.543 (720) | 0.542 (720) | 0.519 (720) | 0.494 (720) | 0.489 (720) | 0.507 (720) | 0.613 (720) | 0.565 (720) | 0.728 (720) | 0.471 (720) | 0.506 (720) | 0.526 (720) | 0.524 (720) | 0.524 (720) | 0.699 (720) | 0.583 (144) | 0.371 (720) |

### project

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Attachment store migration | 42 | 0.690 (42) | 0.714 (42) | 0.690 (42) | 1.000 (14) | 0.714 (42) | 0.738 (42) | 0.714 (42) | 0.690 (42) | 0.690 (42) | 0.714 (42) | 0.714 (42) | 0.690 (42) | 0.762 (42) | 0.690 (42) | 0.762 (42) | 0.690 (42) | 0.690 (42) | 0.690 (42) | 0.667 (42) | 0.667 (42) | 0.786 (42) | 0.714 (14) | 0.571 (42) |
| Build acceleration | 70 | 0.686 (70) | 0.786 (70) | 0.743 (70) | 0.982 (56) | 0.657 (70) | 0.643 (70) | 0.686 (70) | 0.657 (70) | 0.629 (70) | 0.543 (70) | 0.614 (70) | 0.671 (70) | 0.714 (70) | 0.657 (70) | 0.814 (70) | 0.600 (70) | 0.643 (70) | 0.600 (70) | 0.657 (70) | 0.643 (70) | 0.786 (70) | 0.893 (28) | 0.571 (70) |
| Build speed-up | 126 | 0.627 (126) | 0.738 (126) | 0.675 (126) | 1.000 (56) | 0.587 (126) | 0.619 (126) | 0.619 (126) | 0.619 (126) | 0.587 (126) | 0.532 (126) | 0.579 (126) | 0.611 (126) | 0.667 (126) | 0.643 (126) | 0.754 (126) | 0.571 (126) | 0.587 (126) | 0.532 (126) | 0.579 (126) | 0.579 (126) | 0.746 (126) | 0.607 (28) | 0.540 (126) |
| Database upgrade | 98 | 0.592 (98) | 0.776 (98) | 0.694 (98) | 1.000 (42) | 0.551 (98) | 0.582 (98) | 0.561 (98) | 0.582 (98) | 0.541 (98) | 0.510 (98) | 0.551 (98) | 0.551 (98) | 0.714 (98) | 0.653 (98) | 0.745 (98) | 0.500 (98) | 0.541 (98) | 0.531 (98) | 0.551 (98) | 0.551 (98) | 0.786 (98) | - (0) | 0.510 (98) |
| File storage move | 84 | 0.679 (84) | 0.774 (84) | 0.738 (84) | 1.000 (42) | 0.655 (84) | 0.655 (84) | 0.631 (84) | 0.655 (84) | 0.655 (84) | 0.655 (84) | 0.595 (84) | 0.655 (84) | 0.726 (84) | 0.702 (84) | 0.774 (84) | 0.667 (84) | 0.631 (84) | 0.631 (84) | 0.655 (84) | 0.655 (84) | 0.750 (84) | - (0) | 0.571 (84) |
| Localization rollout | 70 | 0.686 (70) | 0.757 (70) | 0.714 (70) | 0.982 (56) | 0.671 (70) | 0.714 (70) | 0.700 (70) | 0.729 (70) | 0.671 (70) | 0.629 (70) | 0.686 (70) | 0.671 (70) | 0.729 (70) | 0.700 (70) | 0.714 (70) | 0.643 (70) | 0.686 (70) | 0.629 (70) | 0.671 (70) | 0.671 (70) | 0.800 (70) | 0.821 (28) | 0.600 (70) |
| Metrics and logs move | 126 | 0.698 (126) | 0.786 (126) | 0.706 (126) | 1.000 (56) | 0.667 (126) | 0.714 (126) | 0.683 (126) | 0.698 (126) | 0.683 (126) | 0.627 (126) | 0.659 (126) | 0.675 (126) | 0.722 (126) | 0.675 (126) | 0.794 (126) | 0.643 (126) | 0.651 (126) | 0.635 (126) | 0.675 (126) | 0.667 (126) | 0.802 (126) | 0.571 (14) | 0.611 (126) |
| Multi-language launch | 154 | 0.675 (154) | 0.851 (154) | 0.753 (154) | 0.964 (56) | 0.682 (154) | 0.669 (154) | 0.675 (154) | 0.656 (154) | 0.675 (154) | 0.584 (154) | 0.630 (154) | 0.617 (154) | 0.760 (154) | 0.721 (154) | 0.753 (154) | 0.649 (154) | 0.649 (154) | 0.630 (154) | 0.675 (154) | 0.675 (154) | 0.799 (154) | 0.857 (14) | 0.532 (154) |
| New onboarding flow | 84 | 0.679 (84) | 0.786 (84) | 0.762 (84) | 1.000 (56) | 0.667 (84) | 0.679 (84) | 0.667 (84) | 0.679 (84) | 0.667 (84) | 0.619 (84) | 0.631 (84) | 0.667 (84) | 0.762 (84) | 0.750 (84) | 0.786 (84) | 0.655 (84) | 0.702 (84) | 0.643 (84) | 0.643 (84) | 0.655 (84) | 0.798 (84) | 0.643 (14) | 0.524 (84) |
| Observability migration | 112 | 0.741 (112) | 0.777 (112) | 0.750 (112) | 0.957 (70) | 0.679 (112) | 0.688 (112) | 0.696 (112) | 0.705 (112) | 0.688 (112) | 0.616 (112) | 0.643 (112) | 0.696 (112) | 0.688 (112) | 0.705 (112) | 0.696 (112) | 0.625 (112) | 0.625 (112) | 0.661 (112) | 0.679 (112) | 0.679 (112) | 0.759 (112) | 0.738 (42) | 0.580 (112) |
| Partner API relaunch | 98 | 0.704 (98) | 0.745 (98) | 0.724 (98) | 1.000 (28) | 0.653 (98) | 0.694 (98) | 0.663 (98) | 0.684 (98) | 0.653 (98) | 0.602 (98) | 0.633 (98) | 0.643 (98) | 0.704 (98) | 0.684 (98) | 0.765 (98) | 0.673 (98) | 0.633 (98) | 0.612 (98) | 0.663 (98) | 0.653 (98) | 0.765 (98) | - (0) | 0.582 (98) |
| Primary database move | 84 | 0.679 (84) | 0.798 (84) | 0.738 (84) | 0.976 (42) | 0.631 (84) | 0.631 (84) | 0.643 (84) | 0.619 (84) | 0.631 (84) | 0.631 (84) | 0.619 (84) | 0.667 (84) | 0.714 (84) | 0.750 (84) | 0.798 (84) | 0.643 (84) | 0.595 (84) | 0.631 (84) | 0.607 (84) | 0.619 (84) | 0.786 (84) | 0.667 (42) | 0.560 (84) |
| Public API v2 | 140 | 0.607 (140) | 0.771 (140) | 0.693 (140) | 0.988 (84) | 0.586 (140) | 0.593 (140) | 0.600 (140) | 0.593 (140) | 0.586 (140) | 0.507 (140) | 0.536 (140) | 0.579 (140) | 0.693 (140) | 0.657 (140) | 0.771 (140) | 0.536 (140) | 0.557 (140) | 0.564 (140) | 0.586 (140) | 0.586 (140) | 0.750 (140) | 0.595 (42) | 0.521 (140) |
| Search relaunch | 168 | 0.637 (168) | 0.792 (168) | 0.732 (168) | 1.000 (70) | 0.601 (168) | 0.673 (168) | 0.619 (168) | 0.679 (168) | 0.595 (168) | 0.542 (168) | 0.607 (168) | 0.601 (168) | 0.720 (168) | 0.690 (168) | 0.774 (168) | 0.607 (168) | 0.685 (168) | 0.565 (168) | 0.589 (168) | 0.595 (168) | 0.798 (168) | 0.643 (42) | 0.571 (168) |
| Search rewrite | 98 | 0.582 (98) | 0.745 (98) | 0.684 (98) | 0.982 (56) | 0.551 (98) | 0.561 (98) | 0.551 (98) | 0.551 (98) | 0.551 (98) | 0.480 (98) | 0.520 (98) | 0.531 (98) | 0.673 (98) | 0.643 (98) | 0.765 (98) | 0.561 (98) | 0.571 (98) | 0.490 (98) | 0.541 (98) | 0.541 (98) | 0.735 (98) | - (0) | 0.469 (98) |
| Signup redesign | 126 | 0.690 (126) | 0.770 (126) | 0.714 (126) | 1.000 (56) | 0.675 (126) | 0.667 (126) | 0.683 (126) | 0.683 (126) | 0.675 (126) | 0.659 (126) | 0.683 (126) | 0.667 (126) | 0.738 (126) | 0.698 (126) | 0.817 (126) | 0.651 (126) | 0.651 (126) | 0.659 (126) | 0.690 (126) | 0.683 (126) | 0.730 (126) | 0.821 (28) | 0.595 (126) |

### staleContainer

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| false | 120 | 0.375 (120) | 0.600 (120) | 0.492 (120) | 0.983 (59) | 0.383 (120) | 0.383 (120) | 0.375 (120) | 0.367 (120) | 0.383 (120) | 0.358 (120) | 0.375 (120) | 0.392 (120) | 0.592 (120) | 0.492 (120) | 0.667 (120) | 0.433 (120) | 0.408 (120) | 0.367 (120) | 0.367 (120) | 0.367 (120) | 0.583 (120) | 0.455 (22) | 0.300 (120) |
| true | 120 | 0.350 (120) | 0.575 (120) | 0.450 (120) | 0.983 (60) | 0.050 (120) | 0.208 (120) | 0.092 (120) | 0.233 (120) | 0.083 (120) | 0.283 (120) | 0.258 (120) | 0.375 (120) | 0.517 (120) | 0.433 (120) | 0.650 (120) | 0.283 (120) | 0.342 (120) | 0.042 (120) | 0.025 (120) | 0.042 (120) | 0.608 (120) | 0.042 (24) | 0.108 (120) |
| none | 1440 | 0.713 (1440) | 0.809 (1440) | 0.761 (1440) | 0.989 (721) | 0.704 (1440) | 0.714 (1440) | 0.714 (1440) | 0.712 (1440) | 0.699 (1440) | 0.626 (1440) | 0.663 (1440) | 0.672 (1440) | 0.743 (1440) | 0.725 (1440) | 0.786 (1440) | 0.658 (1440) | 0.671 (1440) | 0.667 (1440) | 0.703 (1440) | 0.701 (1440) | 0.802 (1440) | 0.783 (290) | 0.615 (1440) |

### newestShown

| Value | Questions | rag-lines | rag-wide | same-layout | read-all | timeline-built | timeline-full | full-no-spoken | full-no-marks | full-no-linking | rag-small | rag-history-small | rag-lines-small | rag-wide-small | same-layout-small | read-all-small | timeline-built-small | timeline-full-small | rag-new | rag-history-new | timeline-tracker | wide-full | agent | product |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| no | 548 | 0.093 (548) | 0.423 (548) | 0.261 (548) | 0.989 (272) | 0.099 (548) | 0.201 (548) | 0.141 (548) | 0.203 (548) | 0.100 (548) | 0.069 (548) | 0.093 (548) | 0.091 (548) | 0.359 (548) | 0.232 (548) | 0.609 (548) | 0.093 (548) | 0.197 (548) | 0.077 (548) | 0.095 (548) | 0.097 (548) | 0.467 (548) | 0.371 (105) | 0.153 (548) |
| yes | 1012 | 0.931 (1012) | 0.943 (1012) | 0.935 (1012) | 0.986 (508) | 0.881 (1012) | 0.859 (1012) | 0.876 (1012) | 0.856 (1012) | 0.877 (1012) | 0.810 (1012) | 0.850 (1012) | 0.879 (1012) | 0.875 (1012) | 0.897 (1012) | 0.826 (1012) | 0.852 (1012) | 0.818 (1012) | 0.838 (1012) | 0.876 (1012) | 0.875 (1012) | 0.911 (1012) | 0.845 (207) | 0.721 (1012) |
| none | 120 | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (60) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (120) | 1.000 (24) | 1.000 (120) |

## Accuracy against time

One point a version: the median time of its answers on a log scale, against its accuracy on the primary questions questions. `analysis-test.chart.tex` is a pgfplots picture to \input in a document that loads pgfplots, and `analysis-test.chart.csv` holds its points.

| Version | Median ms | Accuracy | 95% interval | Answers |
| --- | --- | --- | --- | --- |
| rag-lines | 1094 | 0.565 | [0.529, 0.601] | 720 |
| rag-wide | 1336 | 0.719 | [0.686, 0.751] | 720 |
| same-layout | 1320 | 0.621 | [0.585, 0.656] | 720 |
| read-all | 1186 | 0.997 | [0.984, 1.000] | 360 |
| timeline-built | 1099 | 0.521 | [0.484, 0.557] | 720 |
| timeline-full | 1105 | 0.539 | [0.502, 0.575] | 720 |
| full-no-spoken | 1102 | 0.543 | [0.507, 0.579] | 720 |
| full-no-marks | 1110 | 0.542 | [0.505, 0.578] | 720 |
| full-no-linking | 1094 | 0.519 | [0.483, 0.556] | 720 |
| rag-small | 753 | 0.494 | [0.458, 0.531] | 720 |
| rag-history-small | 758 | 0.489 | [0.453, 0.525] | 720 |
| rag-lines-small | 760 | 0.507 | [0.470, 0.543] | 720 |
| rag-wide-small | 993 | 0.613 | [0.576, 0.647] | 720 |
| same-layout-small | 968 | 0.565 | [0.529, 0.601] | 720 |
| read-all-small | 796 | 0.728 | [0.694, 0.759] | 720 |
| timeline-built-small | 762 | 0.471 | [0.435, 0.507] | 720 |
| timeline-full-small | 763 | 0.506 | [0.469, 0.542] | 720 |
| rag-new | 1087 | 0.526 | [0.490, 0.563] | 720 |
| rag-history-new | 1091 | 0.524 | [0.487, 0.560] | 720 |
| timeline-tracker | 1100 | 0.524 | [0.487, 0.560] | 720 |
| wide-full | 1550 | 0.699 | [0.664, 0.731] | 720 |
| agent | 6823 | 0.583 | [0.502, 0.661] | 144 |
| product | 1663 | 0.371 | [0.336, 0.407] | 720 |

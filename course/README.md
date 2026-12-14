# Course project

Kuroko is a final project for COMS E6998-007 at Columbia University, Fall 2026. This folder holds the project's writing and the runs it reports. The rest of the repository is the product.

| Path | What it holds |
|---|---|
| `report/` | The final report: `report.pdf`, its LaTeX source, and the scripts that write its tables from the runs' files |
| `timeline-comparison.md` | The tutorial: what was compared, the result, the commands of a small run and of the full runs, how to build the report, and what to do when a step fails |
| `results/fresh-comparison/` | The report's main result: plain RAG, line-level dates, a wider search, the fact timeline and the decision index, compared on 20 workspaces made after the rule was written. Its freeze, answers, grades, analysis and the record of spend |
| `results/timeline-comparison/` and `results/timeline-comparison-freeze.json` | The first test of the fact timeline against search: answers, grades, evidence, analysis, and the settings frozen before its test |
| `results/decision-index/` | The follow-up, an index used only to find: its script, its freeze, answers, grades, analysis and the looks made after its test |
| `results/app-final-test/` | The final test: the app rebuilt around the index against the app as it was, on 20 workspaces no run had seen. Its freeze, scripts, answers, grades, analysis and the result, in `result.md` |
| `results/answers-presentation/` | The run shown in the presentation, with its practice runs |
| `proposal/` and `presentation/` | The proposal and the presentation's slides |

The evaluation's commands are part of the product's code, in `packages/evals`. [command-line.md](../docs/command-line.md) gives every option.

# Questions about a tracker item's owner on a given day

This reading was made after the final test, from `new.jsonl.gz`, `old.jsonl.gz` and their grades. It changes nothing in the result, since these questions are history and the rule's harm check does not cover them.

On the 40 questions that ask who held a tracker item on a given day, the new app answered 30 right and the old app 39.

Each of the new app's 10 wrong answers is one line that names a reassignment made after the day asked about, instead of the owner on that day. The old app answered all 10 right. The cause and the fix are in the last section.

| Workspace | Question | Gold | New app's answer |
|---|---|---|---|
| team-3005 | Whose task was LANG-337 on August 4, 2026? | Noor Thackeray | It was reassigned to Milan Morales on 2026-08-10. |
| team-3006 | Who had GROW-430 on September 21, 2026? | Xenia Novak | GROW-430 was reassigned to Ingrid Ferreira on 2026-09-24. |
| team-3008 | Who had ONB-419 on 2026-07-02? | Omar Tanaka | Stellan Raman took over on 2026-07-09. |
| team-3008 | Whose task was PLAT-348 on 2026-07-04? | Dario Brandvold | Tobias Halloran took over (since 2026-07-16; was Dario Brandvold). |
| team-3010 | On September 11, 2026, who was the owner of MON-632? | Wendel Okoro | The ticket was reassigned to Emre Kowalski on 2026-09-15. |
| team-3016 | Who owned STOR-128 on 2026-09-13? | Anika Dlamini | The ticket was reassigned to Uma Ibarra on 2026-09-22. |
| team-3017 | Who owned DB-719 on 2026-11-10? | Priya Eastman | It was reassigned to Sofia Dlamini on 2026-11-16. |
| team-3017 | Who had LOC-340 on October 1, 2026? | Aiko Raman | LOC-340 was reassigned to Priya Eastman on 2026-10-21. |
| team-3018 | Who owned FILE-825 on September 21, 2026? | Wendel Dlamini | Omar Vasquez took over on 2026-10-01. |
| team-3020 | Who owned the old file server shutdown ticket on July 18, 2026? | Tamsin Sandoval | The ticket was reassigned to Zoran Castell on 2026-08-13. |

The answers are quoted as the app wrote them, without the leading dash of a list. All names are made up by the generator.

## The cause and the fix

The kept answers show the cause. All 10 wrong answers ended as partial, with one line. In each, the model's first line had failed the check of numbers in code, and no line had been taken back by the second model's check. The first line named the day asked about, which no excerpt holds. The line under it, the item's later reassignment, passed its checks and was shown alone. Because a line was shown, the deeper search never started, though it can read who held the item on that day from the tracker's own record. 23 of the new app's 30 right answers had lost their first line in the same way, but showed no line under it, so the deeper search followed and answered.

The fix, commit `b0020ea1`, shows no line under a first line that failed its checks, whatever that line cites. Such a reply ends with no line, and the deeper search follows. A test of the whole core on scripted models reproduces the wrong answer and stays with the code.

The fixed app was run on these questions alone, on copies of the prepared data folders, one question at a time. The fix does not change what is stored when a workspace is read, so the folders did not need preparing again.

| Run | Old app | New app | Fixed app |
|---|---|---|---|
| Practice, the first such question in each of the 8 practice workspaces | 7 of 8 | 6 of 8 | 8 of 8 |
| Test, the same 40 questions as above, run once | 39 of 40 | 30 of 40 | 39 of 40 |

On the test questions, 9 of the 10 wrong answers became right. The one still wrong, on LOC-340 in team-3017, now ends as not recorded after the deeper search instead of naming a wrong owner. 33 of the 40 fixed answers came from the deeper search, so the median answer took 5.1 seconds against 4.4 for the new app. Since these test questions had been seen before, the run confirms the fix and is not a new test. The runs cost $1.36.

The folder `on-day-fix/` keeps the fixed answers with their grades and evidence, the commit they ran at, the per-question comparison in `compare.txt` and the record of spend. `scripts/only_on_day.py` copies workspaces keeping only these questions, `scripts/check_hashes.py` checks that a copied workspace still matches its prepared data folder, and `scripts/compare.py` writes `compare.txt`.

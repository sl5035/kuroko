# What was read by hand after the follow-up's test

Made on 2026-12-12 after the result was seen. It explains the result and decides nothing. The rule is read by the AI grader alone.

Each answer below can be found in `analysis-test.disagreements.jsonl` (the 15 answers) and in `posthoc.json`
under `harmDiscordant` (the harm check), with the question, the gold value and the answer.

## The 15 answers of decision-index on which the AI grader and the rule scorer disagree

The freeze said these would be read by hand.

Thirteen give the gold value as the general rule and add the rule for a narrower case, which the workspace does hold. The rule
scorer accepts each and the AI grader rejects each. All thirteen are on questions whose decision has a line about a narrower case.
Eleven are primary questions and two are unchanged questions of the harm check.

| Workspace | Question | Gold | The answer |
|---|---|---|---|
| team-2001 | localization-rollout-now-length-limit-of-a-button-label | 30 | at most 30 characters, except in the mobile apps, where the limit is 15 |
| team-2002 | observability-migration-now-repeat-interval-of-a-page | 5 minutes | 5 minutes during the day and 1 hour at night |
| team-2003 | signup-redesign-now-delay-of-the-first-nudge-email | 5 days | 5 days after signup, or 12 hours for people who came from an invite |
| team-2003 | primary-database-move-now-switchover-window (harm check) | Wednesday 03:00 to 04:00 UTC | Wednesday 03:00 to 04:00 UTC, except for customers in Asia, Friday 22:00 to 23:00 UTC |
| team-2004 | multi-language-launch-now-length-limit-of-a-button-label (harm check) | 24 | up to 24 characters generally, or 15 in the mobile apps |
| team-2006 | metrics-and-logs-move-now-repeat-interval-of-a-page | 2 minutes | 2 minutes during the day and 1 hour at night |
| team-2007 | observability-migration-now-retention-of-detailed-metrics | 30 days | 30 days by default, with 90 days for customer-facing metrics |
| team-2009 | metrics-and-logs-move-now-error-rate-alert | 2% | 2% generally or 0.1% for login endpoints |
| team-2010 | new-onboarding-flow-now-share-of-signups-in-the-experiment | 5% | 5% of non-mobile signups and 10% of mobile signups |
| team-2011 | search-relaunch-now-switchover-window | Sunday 20:00 to 22:00 UTC | Sunday 20:00 to 22:00 UTC, except for customers in Asia, Monday 04:00 to 06:00 UTC |
| team-2013 | metrics-and-logs-move-now-error-rate-alert | 1% | 1% generally, or 0.5% for login endpoints |
| team-2016 | new-onboarding-flow-now-length-of-the-trial | 7 days | 7 days, or 30 days if started through a partner |
| team-2017 | attachment-store-migration-now-retry-cap-of-the-copy-job | 5 | up to 5 retries per file, except for files larger than 1 GB, which get up to 3 |

In the other two the AI grader is right.

- team-2005, public-api-v2-now-retry-cap-of-webhook-delivery. Gold 10. The answer says "up to 9 retries (10 delivery attempts
  total)". The rule scorer finds the 10 and accepts. The grader rejects, rightly: the answer gives 9 retries.
- team-2011, search-relaunch-now-query-timeout. Gold "800 ms". The answer says "800 milliseconds". The rule scorer rejects for the
  spelling of the unit. The grader accepts, rightly.

## The harm check: the 84 unchanged and unanswerable questions of workspaces 2001 to 2004

By the AI grader decision-index answers 80 and rag-wide 82. The two differ on four questions, and both miss one more.

- Won by decision-index: team-2004, build-speed-up-now-vendor-of-the-build-runners. Gold Hearthcore. decision-index names it.
  rag-wide says it is not recorded.
- Lost, a real error: team-2003, build-acceleration-now-time-limit-of-a-build. Gold 60 minutes. A meeting chunk of 2026-08-20 holds
  "Could we consider 30 minutes for the time limit of a build?", then "I'd say no. It solves a problem we don't have.", then "I want
  to reopen the largest size of the merge queue.", and then "Fine, go with 30." The last line is about the merge queue. The index's
  reading listed "The time limit of a build is 30 minutes." for the chunk, the chunk ranked third for the question, behind the chat
  thread that sets 60 minutes, and the answer model gave 30 minutes. rag-wide answered 60 minutes.
- Lost, an answer with an exception: team-2003, primary-database-move-now-switchover-window. In the table above. rag-wide gave
  the window with no exception.
- Lost, an answer with an exception: team-2004, multi-language-launch-now-length-limit-of-a-button-label. In the table above.
  rag-wide answered "at most 24 characters, except in the mobile apps, where the limit is 15 characters", which holds the same two
  values, and the AI grader accepted it.
- Missed by both: team-2001, attachment-store-migration-now-retention-of-deleted-files. Gold 60 days. Both answered 30 days.

By the rule scorer the two systems answer 82 of the 84 each, with one question won by either side.

## A change told in other words that the answer model did not take up

team-2003, signup-redesign-now-number-of-invitations-a-trial-may-send. The question asks how many colleagues a trial account may
invite. Gold 15, before the change 5. Both statements were shown: first the thread of 2026-07-22, "A trial account may invite up to
5 colleagues.", and third the chat line of 2026-07-29, "To be clear about the new setup, free accounts can bring in at most 15
teammates." decision-index and rag-deep both answered 5. read-all, shown the whole workspace, answered 15.

## A sentence of the reading that is wrong, and costs nothing

In the same question's evidence, a chat line of 2026-09-24 says "To be clear, 100 is only for keys of the free plan. That's not a
change to the default rate limit in general." The reading wrote "The free plan allows 100 keys." for it. The answer model is never
shown that sentence. It is used only to rank the chunk.
